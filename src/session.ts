/**
 * NoteTaker factory — the orchestrator that glues capture and the provider.
 *
 * Pipeline (with both sources enabled):
 *
 *   acquireSystemStream() ─┐
 *                          ├─► AudioMixer (stereo: sys=L, mic=R) ──┐
 *   acquireMicStream() ────┘                                       │
 *                                                                  ▼
 *                                                     MediaRecorder (webm/opus)
 *                                                                  │
 *                                                                  ▼
 *                                                     ProviderConnection (Deepgram)
 *
 * One AudioContext, one MediaRecorder, one WebSocket. Per-channel
 * transcripts come back from Deepgram tagged with `channel_index`,
 * which we map back to the originating `Source` via the mixer's
 * `channelMap` before emitting `transcript` events.
 *
 * Responsibilities:
 *   - Acquire system + mic streams, hand them to the mixer
 *   - Run a single recorder + provider connection on top of the mix
 *   - Hot-swap mic device on `devicechange` / track-end without restarting
 *     the recorder or socket
 *   - Drop the system source if the user stops sharing — keep recording
 *     mic-only, channel 0 just goes silent
 *   - Detect provider drops (close, error, silent timeout) and rebuild
 *     recorder + connection together (the mixer + streams stay intact)
 *   - Track session state, accumulate per-source transcripts, emit events
 */

import type { Provider, ProviderConnection } from './providers/base'
import { deepgramProvider } from './providers/deepgram'
import {
  acquireMicStream,
  acquireSystemStream,
  stopStream,
} from './capture/streams'
import { createChunkRecorder, type ChunkRecorder } from './capture/recorder'
import {
  createAudioMixer,
  type AudioMixer,
  type MixerSource,
} from './capture/mixer'
import { onDeviceChange, onTrackEnded } from './capture/device-watcher'
import {
  checkPermissions as checkPermissionsImpl,
  requestPermissions as requestPermissionsImpl,
  watchPermissions,
} from './permissions'
import { TypedEmitter } from './emitter'
import type {
  DeepgramConfig,
  NoteTakerConfig,
  NoteTakerEventMap,
  NoteTakerInstance,
  SessionResult,
  Source,
  Status,
  TranscriptEvent,
} from './types'

interface ResolvedReconnectConfig {
  maxAttempts: number
  initialDelayMs: number
  maxDelayMs: number
  healthTimeoutMs: number
  healthCheckIntervalMs: number
}

const RECONNECT_DEFAULTS: ResolvedReconnectConfig = {
  maxAttempts: 8,
  initialDelayMs: 1_000,
  maxDelayMs: 15_000,
  healthTimeoutMs: 15_000,
  healthCheckIntervalMs: 5_000,
}

function getProvider(name: string): Provider {
  switch (name) {
    case 'deepgram':
      return deepgramProvider
    default:
      throw new Error(`[notetaker] unknown provider: ${name}`)
  }
}

function resolveReconnectConfig(
  transcription: NoteTakerConfig['transcription']
): ResolvedReconnectConfig {
  const cfg = (transcription as DeepgramConfig).reconnect
  return {
    maxAttempts: cfg?.maxAttempts ?? RECONNECT_DEFAULTS.maxAttempts,
    initialDelayMs: cfg?.initialDelayMs ?? RECONNECT_DEFAULTS.initialDelayMs,
    maxDelayMs: cfg?.maxDelayMs ?? RECONNECT_DEFAULTS.maxDelayMs,
    healthTimeoutMs: cfg?.healthTimeoutMs ?? RECONNECT_DEFAULTS.healthTimeoutMs,
    healthCheckIntervalMs: RECONNECT_DEFAULTS.healthCheckIntervalMs,
  }
}

export function createNoteTaker(config: NoteTakerConfig): NoteTakerInstance {
  // -- Validate config -----------------------------------------------------
  if (!config?.transcription?.apiKey) {
    throw new Error('[notetaker] transcription.apiKey is required')
  }
  if (!config.transcription.provider) {
    throw new Error('[notetaker] transcription.provider is required')
  }

  const sources: Source[] = config.sources ?? ['system', 'microphone']
  const autoReconnectMic = config.autoReconnectMic ?? true
  const chunkIntervalMs = config.chunkIntervalMs ?? 250
  const micConfig = config.mic ?? {}
  const micGateConfig = config.micGate
  const reconnectCfg = resolveReconnectConfig(config.transcription)

  const provider = getProvider(config.transcription.provider)
  const emitter = new TypedEmitter<NoteTakerEventMap>()

  // Start watching permission changes immediately so consumers get
  // 'permission-change' events as soon as they attach a listener.
  const unwatchPermissions = watchPermissions((permission, state) => {
    emitter.emit('permission-change', { permission, state })
  })

  // -- Mutable session state ----------------------------------------------
  let status: Status = 'idle'
  let startedAt = 0
  let endedAt = 0

  let systemStream: MediaStream | null = null
  let micStream: MediaStream | null = null
  let mixer: AudioMixer | null = null
  let recorder: ChunkRecorder | null = null
  let connection: ProviderConnection | null = null

  let unwatchSystemTrackEnd: (() => void) | null = null
  let unwatchMicTrackEnd: (() => void) | null = null
  let unwatchDeviceChange: (() => void) | null = null

  let reconnecting = false
  let swappingMic = false
  let healthCheckTimer: ReturnType<typeof setInterval> | null = null

  const transcripts: Record<Source, TranscriptEvent[]> = {
    system: [],
    microphone: [],
  }

  // -- Helpers ------------------------------------------------------------
  function setStatus(next: Status): void {
    if (status === next) return
    status = next
    emitter.emit('status', next)
  }

  /**
   * Map a provider channel index back to a session-level Source via
   * the mixer's channelMap. Falls back to whichever single source is
   * configured when the upstream is mono (channels === 1) and the
   * provider doesn't tag channel.
   */
  function resolveSource(channel: number | undefined): Source | null {
    if (channel != null && mixer) {
      const s = mixer.channelMap[channel]
      if (s) return s
    }
    // Mono / unlabelled — only meaningful when there's exactly one source
    // configured for the session. Otherwise we can't safely guess.
    if (sources.length === 1) return sources[0]!
    return null
  }

  function recordTranscript(
    text: string,
    isFinal: boolean,
    speaker?: number,
    channel?: number
  ): void {
    const source = resolveSource(channel)
    if (!source) {
      // Multichannel session but provider gave us no channel tag — drop
      // it rather than mis-attribute. Shouldn't happen against Deepgram
      // when we've asked for `multichannel: true`.
      return
    }
    const event: TranscriptEvent = {
      source,
      text,
      isFinal,
      timestamp: Date.now(),
      speaker,
      channel,
    }
    transcripts[source].push(event)
    emitter.emit('transcript', event)
  }

  function handleProviderClose(): void {
    // Distinguish intentional close (we set `connection = null` first
    // during teardown) from a real drop. Only the latter triggers a
    // reconnect. We deliberately don't emit `error` here — the upcoming
    // `reconnecting` event is the user-facing signal.
    if ((status === 'recording' || status === 'paused') && connection != null) {
      void reconnect()
    }
  }

  /**
   * Open a fresh provider connection bound to the current mixer.
   * Caller is responsible for swapping it into `connection`.
   */
  async function openProviderConnection(): Promise<ProviderConnection> {
    const channels = mixer?.channels ?? 1
    return provider.connect(config.transcription, {
      channels,
      onTranscript: ({ text, isFinal, speaker, channel }) =>
        recordTranscript(text, isFinal, speaker, channel),
      onError: (err) => {
        // Provider error frames are noisy and almost always followed
        // by a `close`, which `handleProviderClose` turns into a clean
        // reconnect. Surfacing them to the UI banner just means the
        // user sees a flash of provider-flavored text before the
        // reconnect message takes over. Keep them in the dev console.
        if (process.env.NODE_ENV !== 'production') {
          console.warn('[notetaker] provider error', err)
        }
      },
      onClose: handleProviderClose,
    })
  }

  /**
   * Build a recorder bound to the current mixer output and pipe its
   * chunks into the current connection. The closure intentionally
   * reads the live `connection` ref on every chunk so a mid-recording
   * reconnect that swaps the connection picks up the new socket
   * automatically.
   *
   * Note: a reconnect rebuilds BOTH this recorder and the connection
   * (the recorder's first webm chunk carries the initialization
   * segment — without a fresh recorder Deepgram would silently drop
   * everything we send to the new socket).
   */
  function startRecorder(): ChunkRecorder {
    if (!mixer) {
      throw new Error('[notetaker] cannot start recorder before mixer')
    }
    return createChunkRecorder(
      mixer.stream,
      (buffer) => connection?.send(buffer),
      chunkIntervalMs,
      (err) => emitter.emit('error', err)
    )
  }

  // -- Source watchers ----------------------------------------------------

  function watchSystemTrackEnd(stream: MediaStream): void {
    unwatchSystemTrackEnd?.()
    unwatchSystemTrackEnd = onTrackEnded(stream, () => {
      // User stopped sharing the screen / system audio device went away.
      // We can't recover that without another user gesture, so drop the
      // source from the mix and continue with whatever's left.
      if (status !== 'recording' && status !== 'paused') return
      mixer?.removeSource('system')
      systemStream = null
      emitter.emit('source-ended', { source: 'system' })

      // If that was the last source, the session is effectively over.
      if (!micStream) {
        emitter.emit('session-ended', undefined)
        void stopRecording()
      }
    })
  }

  function watchMicTrackEnd(stream: MediaStream): void {
    unwatchMicTrackEnd?.()
    unwatchMicTrackEnd = onTrackEnded(stream, () => {
      if (status !== 'recording' && status !== 'paused') return
      // Track ended — most commonly a hot-unplug or device hop. Try
      // to swap in a fresh mic stream; if that fails we'll have already
      // emitted source-ended via the swap path below.
      void swapMicrophone()
    })
  }

  // -- Microphone hot-swap (device change / track end) --------------------
  /**
   * Reacquire the microphone stream and slot it into the mixer's mic
   * channel without touching the recorder or the WebSocket. Used in
   * three situations:
   *   1. `devicechange` event fired (user picked AirPods from menu bar)
   *   2. The current mic track `ended` (BT drop, device unplugged)
   *   3. Caller explicitly asked us to refresh the mic
   *
   * The output `mixer.stream` reference doesn't change, so the
   * MediaRecorder keeps emitting webm chunks across the swap.
   */
  async function swapMicrophone(): Promise<void> {
    if (swappingMic) return
    if (!sources.includes('microphone')) return
    if (!mixer) return
    swappingMic = true
    try {
      const next = await acquireMicStream(micConfig)
      // The new stream replaces the old in the AudioContext graph; the
      // old tracks are stopped by the mixer.
      mixer.swapSource('microphone', next)
      micStream = next
      watchMicTrackEnd(next)
      emitter.emit('source-changed', { source: 'microphone' })
    } catch (err) {
      // Couldn't get a new mic — drop the source from the mix so the
      // session keeps going on system-only (or shuts down cleanly if
      // mic was the only source).
      mixer.removeSource('microphone')
      micStream = null
      unwatchMicTrackEnd?.()
      unwatchMicTrackEnd = null
      emitter.emit('error', err instanceof Error ? err : new Error(String(err)))
      emitter.emit('source-ended', { source: 'microphone' })
      if (!systemStream) {
        emitter.emit('session-ended', undefined)
        void stopRecording()
      }
    } finally {
      swappingMic = false
    }
  }

  // -- Reconnect (single connection + recorder, mixer survives) -----------
  /**
   * Atomically rebuild the provider connection AND the MediaRecorder.
   * The mixer + underlying MediaStreams are preserved across the rebuild.
   *
   * The MediaRecorder restart is mandatory: webm's initialization
   * segment ships in the very first chunk a recorder emits. Reconnecting
   * just the socket would feed Deepgram headerless opus, which it
   * silently drops — the session "recovers" but produces no transcripts.
   */
  async function reconnect(): Promise<void> {
    if (reconnecting) return
    if (status !== 'recording' && status !== 'paused') return
    if (!mixer) return
    reconnecting = true

    // Tear down recorder + connection but keep the mixer/streams alive.
    recorder?.stop()
    recorder = null
    connection?.close()
    connection = null

    const { maxAttempts, initialDelayMs, maxDelayMs } = reconnectCfg
    let delay = initialDelayMs

    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (status !== 'recording' && status !== 'paused') return

        emitter.emit('reconnecting', {
          attempt: attempt + 1,
          maxAttempts,
        })

        try {
          connection = await openProviderConnection()

          // Session may have stopped while the socket handshake was
          // in flight; clean up the connection we just opened.
          if (status !== 'recording' && status !== 'paused') {
            connection.close()
            connection = null
            return
          }

          recorder = startRecorder()
          if (status === 'paused') recorder.pause()

          emitter.emit('reconnected', undefined)
          return
        } catch {
          // Per-attempt errors stay quiet on purpose — consumers see
          // the `reconnecting` events while we retry and a single
          // `session-ended` if we ultimately give up.
          if (attempt < maxAttempts - 1) {
            await new Promise<void>((r) => setTimeout(r, delay))
            delay = Math.min(delay * 2, maxDelayMs)
          }
        }
      }

      // Out of attempts. Release every capture resource we still hold
      // (mic indicator off, screen-share audio released, AudioContext
      // closed, watchers detached) before signalling the failure. We
      // intentionally don't touch `transcripts` — anything captured
      // before the drop is still available via stopRecording().
      teardownAll()
      endedAt = Date.now()
      setStatus('error')
      emitter.emit('session-ended', undefined)
    } finally {
      reconnecting = false
    }
  }

  // -- Health monitor -----------------------------------------------------
  function startHealthMonitor(): void {
    if (healthCheckTimer !== null) return
    if (reconnectCfg.healthTimeoutMs <= 0) return

    const intervalMs = Math.max(
      1_000,
      Math.min(reconnectCfg.healthCheckIntervalMs, reconnectCfg.healthTimeoutMs)
    )

    healthCheckTimer = setInterval(() => {
      if (status !== 'recording') return
      if (reconnecting) return
      const conn = connection
      if (!conn || !conn.isOpen) return
      // Skip until the very first server message arrives — gives newly
      // opened sockets a grace period beyond just "open".
      if (conn.lastMessageAt === 0) return

      const stale = Date.now() - conn.lastMessageAt
      if (stale > reconnectCfg.healthTimeoutMs) {
        if (process.env.NODE_ENV !== 'production') {
          console.warn(
            `[notetaker] provider went silent for ${stale}ms — reconnecting`
          )
        }
        void reconnect()
      }
    }, intervalMs)
  }

  function stopHealthMonitor(): void {
    if (healthCheckTimer !== null) {
      clearInterval(healthCheckTimer)
      healthCheckTimer = null
    }
  }

  // -- Public methods -----------------------------------------------------
  async function startRecording(): Promise<void> {
    if (status === 'recording' || status === 'connecting') {
      throw new Error('[notetaker] already recording')
    }

    transcripts.system = []
    transcripts.microphone = []
    startedAt = 0
    endedAt = 0

    setStatus('connecting')

    try {
      // Acquire every configured source up-front. Failures here are
      // fatal — we want explicit errors when permissions/devices are
      // unavailable rather than a half-functioning session.
      const acquired: Partial<Record<MixerSource, MediaStream>> = {}
      if (sources.includes('system')) {
        systemStream = await acquireSystemStream()
        acquired.system = systemStream
      }
      if (sources.includes('microphone')) {
        micStream = await acquireMicStream(micConfig)
        acquired.microphone = micStream
      }

      mixer = createAudioMixer({
        sources: sources as MixerSource[],
        streams: acquired,
        micGate: micGateConfig,
      })

      connection = await openProviderConnection()
      recorder = startRecorder()

      if (systemStream) watchSystemTrackEnd(systemStream)
      if (micStream) watchMicTrackEnd(micStream)

      if (autoReconnectMic && sources.includes('microphone')) {
        unwatchDeviceChange = onDeviceChange(() => {
          // Devicechange fires for input AND output devices and can be
          // chatty — `swapMicrophone` is internally idempotent.
          if (status === 'recording' || status === 'paused') {
            void swapMicrophone()
          }
        })
      }

      startedAt = Date.now()
      setStatus('recording')
      startHealthMonitor()
    } catch (err) {
      teardownAll()
      setStatus('error')
      const error = err instanceof Error ? err : new Error(String(err))
      emitter.emit('error', error)
      throw error
    }
  }

  function teardownAll(): void {
    stopHealthMonitor()

    unwatchDeviceChange?.()
    unwatchDeviceChange = null
    unwatchMicTrackEnd?.()
    unwatchMicTrackEnd = null
    unwatchSystemTrackEnd?.()
    unwatchSystemTrackEnd = null

    recorder?.stop()
    recorder = null
    connection?.close()
    connection = null
    mixer?.stop()
    mixer = null

    // The mixer stops its own attached streams, but if mixer creation
    // never happened we need to clean up directly.
    stopStream(systemStream)
    stopStream(micStream)
    systemStream = null
    micStream = null
  }

  async function stopRecording(): Promise<SessionResult> {
    if (status === 'idle' || status === 'stopped') {
      return {
        durationMs: 0,
        startedAt: startedAt || Date.now(),
        endedAt: endedAt || Date.now(),
        transcripts: {
          system: [...transcripts.system],
          microphone: [...transcripts.microphone],
        },
      }
    }

    teardownAll()
    unwatchPermissions()

    endedAt = Date.now()
    setStatus('stopped')

    return {
      durationMs: Math.max(0, endedAt - startedAt),
      startedAt,
      endedAt,
      transcripts: {
        system: [...transcripts.system],
        microphone: [...transcripts.microphone],
      },
    }
  }

  function pause(): void {
    if (status !== 'recording') return
    recorder?.pause()
    setStatus('paused')
  }

  function resume(): void {
    if (status !== 'paused') return
    recorder?.resume()
    connection?.ping()
    setStatus('recording')
  }

  return {
    startRecording,
    stopRecording,
    pause,
    resume,
    getStatus: () => status,
    checkPermissions: () => checkPermissionsImpl(),
    requestPermissions: (perms) => requestPermissionsImpl(perms),
    on: (event, handler) => emitter.on(event, handler),
    off: (event, handler) => emitter.off(event, handler),
  }
}
