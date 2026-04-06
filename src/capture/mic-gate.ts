/**
 * System-audio-aware mic gate.
 *
 * Problem: on speaker setups, the remote party's voice leaks out of the
 * speakers into the mic and gets transcribed twice. Chromium's AEC3
 * can't help because it only cancels audio Chromium itself rendered,
 * not audio coming from another app (Zoom, Meet, Teams, etc.).
 *
 * Fix: use a Web Audio graph to gate the mic whenever the system-audio
 * stream has meaningful energy. We measure RMS on the system stream in
 * real time and duck the mic `GainNode` to 0 while system audio is
 * "hot", with a short release tail so we don't chop the last syllable.
 *
 *        system stream ──► AnalyserNode (RMS loop)
 *                                │
 *                                ▼ gain control
 *        mic stream ──► GainNode ──► MediaStreamDestination ──► recorder
 *
 * When the user is silent and the remote party is talking, mic energy
 * is dominated by the speaker bleed — we gate it out.
 * When the user talks and the remote isn't, system RMS is near-zero,
 * the gate stays open, and the mic is transcribed normally.
 * During true cross-talk the mic gets dropped in favour of the system
 * side; that's an acceptable trade for meeting notes because the
 * system side captures the remote speaker cleanly anyway.
 */

export interface MicGateConfig {
  /**
   * System-audio RMS (0-1) above which the mic is considered echoed
   * and gets gated. 0.01 is a reasonable default — well above noise
   * floor, well below speech level. Lower = more aggressive gating.
   */
  threshold?: number
  /**
   * How long (ms) system audio must stay below `threshold` before the
   * mic is reopened. Prevents gate flutter between words.
   */
  releaseMs?: number
  /**
   * Gain ramp time (ms) for open/close transitions. Short ramps keep
   * it responsive; too-short causes audible clicks.
   */
  rampMs?: number
  /**
   * RMS sample interval (ms). 20ms is fine — that's ~50Hz control rate.
   */
  sampleIntervalMs?: number
}

export interface MicGate {
  /** The gated mic stream to feed into the recorder. */
  stream: MediaStream
  /** Tear down the AudioContext + timers. */
  stop(): void
}

/**
 * Wires up the mic gate. Takes the raw system + mic streams and
 * returns a new mic stream that's been ducked against system audio.
 */
export function createMicGate(
  systemStream: MediaStream,
  micStream: MediaStream,
  config: MicGateConfig = {},
): MicGate {
  const threshold = config.threshold ?? 0.01
  const releaseMs = config.releaseMs ?? 250
  const rampMs = config.rampMs ?? 15
  const sampleIntervalMs = config.sampleIntervalMs ?? 20

  // Use a single AudioContext for both paths so they share a clock.
  const ctx = new AudioContext()

  // -- System side: analyser only, no output path -----------------------
  const systemSource = ctx.createMediaStreamSource(systemStream)
  const analyser = ctx.createAnalyser()
  analyser.fftSize = 512
  analyser.smoothingTimeConstant = 0 // we want raw, unsmoothed RMS
  systemSource.connect(analyser)

  const rmsBuffer = new Float32Array(analyser.fftSize)

  // -- Mic side: gain → destination -------------------------------------
  const micSource = ctx.createMediaStreamSource(micStream)
  const gain = ctx.createGain()
  gain.gain.value = 1
  const destination = ctx.createMediaStreamDestination()
  micSource.connect(gain)
  gain.connect(destination)

  // -- Control loop ------------------------------------------------------
  let gateClosed = false
  let lastHotAt = 0

  function currentRms(): number {
    analyser.getFloatTimeDomainData(rmsBuffer)
    let sum = 0
    for (let i = 0; i < rmsBuffer.length; i++) {
      const s = rmsBuffer[i]!
      sum += s * s
    }
    return Math.sqrt(sum / rmsBuffer.length)
  }

  function setGain(target: number): void {
    const now = ctx.currentTime
    gain.gain.cancelScheduledValues(now)
    gain.gain.setValueAtTime(gain.gain.value, now)
    gain.gain.linearRampToValueAtTime(target, now + rampMs / 1000)
  }

  const interval = setInterval(() => {
    const rms = currentRms()
    const now = performance.now()

    if (rms >= threshold) {
      lastHotAt = now
      if (!gateClosed) {
        gateClosed = true
        setGain(0)
      }
    } else if (gateClosed && now - lastHotAt >= releaseMs) {
      gateClosed = false
      setGain(1)
    }
  }, sampleIntervalMs)

  return {
    stream: destination.stream,
    stop(): void {
      clearInterval(interval)
      try {
        systemSource.disconnect()
        analyser.disconnect()
        micSource.disconnect()
        gain.disconnect()
      } catch {
        // ignore — already torn down
      }
      void ctx.close().catch(() => {})
    },
  }
}
