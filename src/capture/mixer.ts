/**
 * Single-AudioContext mixer that merges every active capture source into
 * one MediaStream the recorder + provider can consume.
 *
 * Why mix instead of running one provider connection per source?
 *   - A single Deepgram WebSocket means half the connection-management
 *     surface area (one keepalive, one health monitor, one reconnect
 *     loop) and half the wss handshakes per session.
 *   - Routing each source to its own audio channel preserves the
 *     "which source is talking" signal (Deepgram's `multichannel: true`
 *     mode tags every result with `channel_index`), so we lose nothing
 *     by combining them.
 *   - The output MediaStream is *stable*: swapping a microphone device
 *     mid-recording rewires the AudioContext graph behind it, but the
 *     destination tracks never change. The MediaRecorder + WebSocket
 *     keep producing webm chunks across the swap with no interruption.
 *
 * Channel layout (when both sources are active):
 *
 *        ┌──────────────┐
 *        │ system       ├──► [GainNode mono] ───► merger ch 0 (L)
 *        └──────────────┘            │
 *                                    └─► AnalyserNode (RMS for mic gate)
 *                                                    │
 *        ┌──────────────┐                            ▼
 *        │ microphone   ├──► [GainNode mono = gate] ─► merger ch 1 (R)
 *        └──────────────┘
 *
 *        merger ──► MediaStreamDestinationNode ──► output MediaStream
 *
 * When only one source is configured, the mixer collapses to a mono
 * graph (no merger, no gate) so we don't pay for stereo encoding when
 * we don't need it.
 */

import { stopStream } from './streams'

export type MixerSource = 'system' | 'microphone'

/**
 * Tuning knobs for the system-audio-aware mic gate.
 *
 * The gate prevents the remote party's voice — playing through the
 * user's speakers and bleeding into the mic — from being transcribed
 * twice. It only kicks in when both sources are active; with mic-only
 * or system-only sessions there's nothing to gate against.
 */
export interface MicGateConfig {
  /**
   * System-audio RMS (0-1) above which the mic is considered echoed
   * and gets gated. 0.01 is well above noise floor and well below
   * speech level. Lower = more aggressive gating.
   * @default 0.01
   */
  threshold?: number
  /**
   * How long (ms) system audio must stay below `threshold` before the
   * mic is reopened. Prevents gate flutter between words.
   * @default 250
   */
  releaseMs?: number
  /**
   * Gain ramp time (ms) for open/close transitions. Short ramps stay
   * responsive; too-short causes audible clicks.
   * @default 15
   */
  rampMs?: number
  /**
   * RMS sample interval (ms). 20ms ≈ 50Hz control rate, plenty for
   * speech-band gating.
   * @default 20
   */
  sampleIntervalMs?: number
}

export interface MixerInit {
  /** Sources the mixer should provision channels for. Order is irrelevant. */
  sources: MixerSource[]
  /**
   * Initial streams keyed by source. Any source listed in `sources` but
   * missing here starts silent and can be wired up later via `swapSource`.
   */
  streams: Partial<Record<MixerSource, MediaStream>>
  /**
   * Mic-gate tuning. `false` disables it. Only takes effect when both
   * `system` and `microphone` are in `sources` — a single-source session
   * has nothing to gate against.
   */
  micGate?: MicGateConfig | false
}

export interface AudioMixer {
  /** The single output stream to feed into the MediaRecorder. */
  readonly stream: MediaStream
  /** 1 (mono) or 2 (stereo) — matches the channel count of `stream`. */
  readonly channels: number
  /**
   * Maps channel index → source name. Use this to convert Deepgram's
   * `channel_index[0]` back into a meaningful source. Only populated
   * for the channels actually wired up.
   */
  readonly channelMap: Readonly<Partial<Record<number, MixerSource>>>

  /**
   * Hot-swap a source's underlying MediaStream. The new stream is wired
   * into the same channel as the old one and the previous stream is
   * stopped. The output `stream` reference does NOT change — the
   * MediaRecorder feeding off it keeps running uninterrupted.
   *
   * Throws if `source` was not declared in the original `sources` list.
   */
  swapSource(source: MixerSource, stream: MediaStream): void

  /**
   * Disconnect a source from the graph. The channel it occupied stays
   * in the output (so the channel layout never changes mid-session) but
   * goes silent. Useful when the user stops screen-sharing — we keep
   * the existing socket alive and continue with mic-only audio.
   */
  removeSource(source: MixerSource): void

  /** Whether the source currently has a live stream attached. */
  hasSource(source: MixerSource): boolean

  /** Tear down the AudioContext + every source and stop all tracks. */
  stop(): void
}

interface SourceWiring {
  stream: MediaStream
  /** Newly created on every swap; lives only as long as `stream`. */
  sourceNode: MediaStreamAudioSourceNode
  /**
   * The downmix-to-mono GainNode for this source. Stable across swaps
   * because it's the node connected to the merger / destination.
   *
   * For the microphone in dual-source mode, this same gain node also
   * acts as the mic gate (its value is modulated by the mic-gate loop).
   */
  gain: GainNode
}

/**
 * Build the mixer. Synchronous — once it returns the output `stream`
 * is ready for a MediaRecorder. AudioContext is created in the
 * 'running' state; some browsers may auto-suspend until user gesture,
 * but every entry point we hit (start/resume) is already inside one.
 */
export function createAudioMixer(init: MixerInit): AudioMixer {
  if (init.sources.length === 0) {
    throw new Error('[notetaker] mixer requires at least one source')
  }

  const ctx = new AudioContext()
  const isStereo = init.sources.length === 2
  const wantsSystem = init.sources.includes('system')
  const wantsMic = init.sources.includes('microphone')

  // -- Build the channel map up-front so it's stable for the lifetime --
  // System always lives on channel 0 (left), microphone on channel 1
  // (right) when both are present. In single-source mode the lone
  // source occupies channel 0 of the mono output.
  const channelMap: Partial<Record<number, MixerSource>> = {}
  if (isStereo) {
    if (wantsSystem) channelMap[0] = 'system'
    if (wantsMic) channelMap[1] = 'microphone'
  } else if (wantsSystem) {
    channelMap[0] = 'system'
  } else if (wantsMic) {
    channelMap[0] = 'microphone'
  }

  // -- Build the destination ----------------------------------------------
  const dest = ctx.createMediaStreamDestination()
  // Some browsers default to channelCount=2 with channelCountMode='max'
  // even on a mono input — pin both so the encoded webm matches what
  // we tell Deepgram via `multichannel`.
  dest.channelCount = isStereo ? 2 : 1
  dest.channelCountMode = 'explicit'
  dest.channelInterpretation = 'speakers'

  // -- Build the merger (only for stereo) ---------------------------------
  const merger = isStereo ? ctx.createChannelMerger(2) : null
  if (merger) merger.connect(dest)

  // -- Build the mic-gate analyser (only for stereo + gate enabled) -------
  const micGateConfig = init.micGate
  const micGateEnabled = isStereo && micGateConfig !== false
  const gateThreshold =
    typeof micGateConfig === 'object' ? (micGateConfig.threshold ?? 0.01) : 0.01
  const gateReleaseMs =
    typeof micGateConfig === 'object' ? (micGateConfig.releaseMs ?? 250) : 250
  const gateRampMs =
    typeof micGateConfig === 'object' ? (micGateConfig.rampMs ?? 15) : 15
  const gateSampleMs =
    typeof micGateConfig === 'object'
      ? (micGateConfig.sampleIntervalMs ?? 20)
      : 20

  const analyser = micGateEnabled ? ctx.createAnalyser() : null
  const rmsBuffer = analyser ? new Float32Array(analyser.fftSize) : null
  if (analyser) {
    analyser.fftSize = 512
    analyser.smoothingTimeConstant = 0
  }

  // -- Build per-source gain nodes (stable; outlive any single stream) ---
  const wiring: Partial<Record<MixerSource, SourceWiring>> = {}

  function makeChannelGain(): GainNode {
    const g = ctx.createGain()
    g.channelCount = 1
    g.channelCountMode = 'explicit'
    g.channelInterpretation = 'speakers'
    g.gain.value = 1
    return g
  }

  function attachToOutput(source: MixerSource, gain: GainNode): void {
    if (merger) {
      // Stereo: route to the merger input that matches our channel map.
      const channel = channelMap[0] === source ? 0 : 1
      gain.connect(merger, 0, channel)
    } else {
      // Mono: lone source goes straight to destination.
      gain.connect(dest)
    }
  }

  function disconnectSourceNode(source: MixerSource): void {
    const w = wiring[source]
    if (!w) return
    try {
      w.sourceNode.disconnect()
    } catch {
      // Already disconnected — ignore.
    }
    stopStream(w.stream)
  }

  function wireSource(source: MixerSource, stream: MediaStream): void {
    const sourceNode = ctx.createMediaStreamSource(stream)

    let gain = wiring[source]?.gain
    if (!gain) {
      gain = makeChannelGain()
      attachToOutput(source, gain)

      // Wire the system analyser the first time the system source arrives.
      // Connect *to* the gain (the post-downmix mono signal) so RMS is a
      // stable mono number regardless of the input device's channel count.
      if (source === 'system' && analyser) {
        gain.connect(analyser)
      }
    }

    sourceNode.connect(gain)
    wiring[source] = { stream, sourceNode, gain }
  }

  // -- Initial wiring ------------------------------------------------------
  for (const source of init.sources) {
    const stream = init.streams[source]
    if (stream) wireSource(source, stream)
  }

  // -- Mic-gate control loop ----------------------------------------------
  let gateInterval: ReturnType<typeof setInterval> | null = null
  if (analyser && rmsBuffer) {
    let gateClosed = false
    let lastHotAt = 0

    const measureRms = (): number => {
      analyser.getFloatTimeDomainData(rmsBuffer)
      let sum = 0
      for (let i = 0; i < rmsBuffer.length; i++) {
        const s = rmsBuffer[i]!
        sum += s * s
      }
      return Math.sqrt(sum / rmsBuffer.length)
    }

    const setMicGain = (target: number): void => {
      const micGain = wiring.microphone?.gain
      if (!micGain) return
      const now = ctx.currentTime
      micGain.gain.cancelScheduledValues(now)
      micGain.gain.setValueAtTime(micGain.gain.value, now)
      micGain.gain.linearRampToValueAtTime(target, now + gateRampMs / 1000)
    }

    gateInterval = setInterval(() => {
      // Gate only matters when system audio is actually flowing into us.
      if (!wiring.system) return

      const rms = measureRms()
      const now = performance.now()

      if (rms >= gateThreshold) {
        lastHotAt = now
        if (!gateClosed) {
          gateClosed = true
          setMicGain(0)
        }
      } else if (gateClosed && now - lastHotAt >= gateReleaseMs) {
        gateClosed = false
        setMicGain(1)
      }
    }, gateSampleMs)
  }

  // -- Public surface ------------------------------------------------------
  return {
    stream: dest.stream,
    channels: isStereo ? 2 : 1,
    channelMap,

    hasSource(source) {
      return wiring[source] != null
    },

    swapSource(source, nextStream) {
      // Reject sources that weren't declared at construction — the
      // channel map is fixed for the session so we can't grow into a
      // new channel mid-stream without rebuilding the recorder, which
      // defeats the whole point of having a stable destination.
      if (!init.sources.includes(source)) {
        throw new Error(
          `[notetaker] mixer: ${source} is not part of this session's source set`
        )
      }
      // If the same MediaStream is handed back, no-op.
      if (wiring[source]?.stream === nextStream) return

      disconnectSourceNode(source)
      wireSource(source, nextStream)
    },

    removeSource(source) {
      const w = wiring[source]
      if (!w) return
      try {
        w.sourceNode.disconnect()
      } catch {
        // ignore
      }
      stopStream(w.stream)
      // Keep the gain node connected to the merger/destination so the
      // channel slot remains; it just goes silent.
      delete wiring[source]
    },

    stop() {
      if (gateInterval !== null) {
        clearInterval(gateInterval)
        gateInterval = null
      }
      for (const source of Object.keys(wiring) as MixerSource[]) {
        disconnectSourceNode(source)
      }
      try {
        analyser?.disconnect()
        merger?.disconnect()
      } catch {
        // ignore
      }
      void ctx.close().catch(() => {})
    },
  }
}
