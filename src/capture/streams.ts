/**
 * Audio stream acquisition.
 *
 * This module knows nothing about transcription providers.
 * It just asks the browser / Electron for system audio and mic streams.
 */

import type { MicConfig } from '../types.js'

/**
 * Acquires the system audio stream via `getDisplayMedia({ audio: true })`.
 * Relies on the main process having called `setDisplayMediaRequestHandler`
 * with `{ audio: 'loopback' }` (see src/main.ts → `registerHandler`).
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
  config: MicConfig = {},
): Promise<MediaStream> {
  const audio: MediaTrackConstraints = {
    echoCancellation: config.echoCancellation ?? true,
    noiseSuppression: config.noiseSuppression ?? true,
  }
  if (config.deviceId) audio.deviceId = { exact: config.deviceId }

  return navigator.mediaDevices.getUserMedia({ audio, video: false })
}

/**
 * Stops every track on a MediaStream.
 */
export function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach(track => track.stop())
}
