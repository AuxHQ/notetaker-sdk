/**
 * Transcription provider interface.
 *
 * Every provider implementation must expose a `connect` function that
 * returns an opaque `ProviderConnection` the session layer can drive.
 */

import type { TranscriptionConfig } from '../types.js'

export interface ProviderConnection {
  /** Sends an opus/webm audio chunk to the provider. No-ops if not open. */
  send(buffer: ArrayBuffer): void
  /** Gracefully closes the provider connection, flushing any buffered text. */
  close(): void
  /** True if the underlying socket is currently open. */
  readonly isOpen: boolean
}

export interface ProviderConnectOptions {
  onTranscript: (text: string, isFinal: boolean) => void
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
    options: ProviderConnectOptions,
  ): Promise<ProviderConnection>
}
