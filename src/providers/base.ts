/**
 * Transcription provider interface.
 *
 * Every provider implementation must expose a `connect` function that
 * returns an opaque `ProviderConnection` the session layer can drive.
 */

import type { TranscriptionConfig } from '../types'

export interface ProviderConnection {
  /** Sends an opus/webm audio chunk to the provider. No-ops if not open. */
  send(buffer: ArrayBuffer): void
  /** Gracefully closes the provider connection, flushing any buffered text. */
  close(): void
  /** True if the underlying socket is currently open. */
  readonly isOpen: boolean
  /**
   * Wall-clock timestamp (epoch millis) of the most recent message we
   * received from the provider — including keepalive acks. The session
   * layer uses this to detect silently-dead sockets that never raise
   * `close`/`error`. `0` if no messages have arrived yet.
   */
  readonly lastMessageAt: number
  /**
   * Best-effort liveness probe. Sends a no-op to the provider so we can
   * tell if the socket is still alive without waiting for organic audio
   * traffic. No-ops if the provider can't probe or if the socket is not
   * currently open.
   */
  ping(): void
}

/**
 * One transcription chunk surfaced by the provider.
 *
 * `channel` is only set when the upstream stream is multi-channel (e.g.
 * the mixer's stereo output, where channel 0 = system and 1 = mic).
 * The session layer maps it back to a `Source` via the mixer's
 * `channelMap`.
 */
export interface ProviderTranscript {
  text: string
  isFinal: boolean
  speaker?: number
  channel?: number
}

export interface ProviderConnectOptions {
  /**
   * Audio metadata from the capture pipeline. Providers that support
   * multichannel transcription (e.g. Deepgram) use this to opt into
   * per-channel results. Mono inputs should pass `channels: 1`.
   */
  channels: number
  onTranscript: (event: ProviderTranscript) => void
  onError: (err: Error) => void
  onClose: () => void
}

export interface Provider {
  /**
   * Opens a realtime transcription connection. Resolves only once the
   * underlying socket is ready to accept audio — callers can safely send
   * bytes immediately after `await`.
   */
  connect(
    config: TranscriptionConfig,
    options: ProviderConnectOptions
  ): Promise<ProviderConnection>
}
