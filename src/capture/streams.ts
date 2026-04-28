/**
 * Audio stream acquisition.
 *
 * This module knows nothing about transcription providers.
 * It just asks the browser / Electron for system audio and mic streams.
 */

import type { MicConfig } from '../types'

/**
 * Acquires the system audio stream via `getDisplayMedia({ audio: true })`.
 * Relies on the main process having called `setDisplayMediaRequestHandler`
 * with `{ audio: 'loopback' }` (see the Electron main process → `registerHandler`).
 */
export async function acquireSystemStream(): Promise<MediaStream> {
  return navigator.mediaDevices.getDisplayMedia({
    video: false,
    audio: true,
  })
}

/**
 * Acquires the microphone stream via `getUserMedia`.
 */
export async function acquireMicStream(
  config: MicConfig = {}
): Promise<MediaStream> {
  // AEC is the first line of defence against system-audio bleeding into
  // the mic and getting double-transcribed. Chromium's AEC3 uses the
  // default output device as its reference signal, so as long as the
  // user's call audio is playing through the default output device,
  // the echo path is cancelled before the mic stream ever reaches the
  // recorder. Works for speaker users; headphones make the whole
  // problem moot.
  const audio: MediaTrackConstraints = {
    echoCancellation: config.echoCancellation ?? true,
    noiseSuppression: config.noiseSuppression ?? true,
    autoGainControl: config.autoGainControl ?? true,
  }
  if (config.deviceId) audio.deviceId = { exact: config.deviceId }

  return navigator.mediaDevices.getUserMedia({ audio, video: false })
}

/**
 * Stops every track on a MediaStream.
 */
export function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((track) => track.stop())
}
