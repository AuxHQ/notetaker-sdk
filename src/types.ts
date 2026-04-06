/**
 * Public types for notetaker-sdk.
 */

import type { MicGateConfig } from './capture/mic-gate.js'

export type { MicGateConfig }

export type Source = 'system' | 'microphone'

export type Status =
  | 'idle'
  | 'connecting'
  | 'recording'
  | 'paused'
  | 'stopped'
  | 'error'

/** A single transcript chunk emitted on the `transcript` event. */
export interface TranscriptEvent {
  source: Source
  text: string
  isFinal: boolean
  /** Wall-clock epoch millis when this chunk was received. */
  timestamp: number
}

/** Provider-specific options are passed through verbatim. */
export type ProviderOptions = Record<string, unknown>

export interface DeepgramConfig {
  provider: 'deepgram'
  apiKey: string
  /**
   * Override the default Deepgram WebSocket URL.
   * Useful for routing audio through your own backend proxy.
   */
  providerUrl?: string
  /**
   * Direct passthrough to Deepgram Live API query parameters.
   * See https://developers.deepgram.com/reference/speech-to-text-api/listen-streaming
   */
  options?: ProviderOptions
}

export type TranscriptionConfig = DeepgramConfig

export interface MicConfig {
  /**
   * Browser AEC. Subtracts the default output device's signal from the
   * mic input, which kills the "system audio gets heard by the mic and
   * transcribed twice" bleed when users are on speakers. Defaults to
   * `true` — only turn it off if you know what you're doing.
   */
  echoCancellation?: boolean
  /** Chromium noise suppression. Default: `true`. */
  noiseSuppression?: boolean
  /** Chromium auto gain control. Default: `true`. */
  autoGainControl?: boolean
  deviceId?: string
}

export interface NoteTakerConfig {
  transcription: TranscriptionConfig
  sources?: Source[]
  mic?: MicConfig
  /**
   * Tune the system-audio-aware mic gate. Pass `false` to disable it
   * entirely, an object to override specific fields, or omit to use
   * sensible defaults. Only takes effect when both `system` and
   * `microphone` are in `sources` (a single-source session has nothing
   * to gate against).
   */
  micGate?: MicGateConfig | false
  autoReconnectMic?: boolean
  chunkIntervalMs?: number
}

export interface SessionResult {
  durationMs: number
  startedAt: number
  endedAt: number
  transcripts: Record<Source, TranscriptEvent[]>
}

/**
 * Permissions the SDK cares about.
 *
 *   - `microphone`   — standard WebRTC mic access
 *   - `systemAudio`  — macOS "Screen & System Audio Recording"; a no-op
 *                      on Windows and Linux where no prompt is required
 */
export type Permission = 'microphone' | 'systemAudio'

/**
 * A permission's current state, as reported by the Permissions API
 * or heuristically inferred for system audio.
 *
 *   - `granted`  — ready to capture
 *   - `denied`   — user actively denied; requires Settings to recover
 *   - `prompt`   — will prompt on next acquisition attempt
 *   - `unknown`  — status could not be determined (old browser, no API)
 */
export type PermissionState = 'granted' | 'denied' | 'prompt' | 'unknown'

export type PermissionsSnapshot = Record<Permission, PermissionState>

export interface PermissionChangeEvent {
  permission: Permission
  state: PermissionState
}

export type NoteTakerEventMap = {
  transcript: TranscriptEvent
  status: Status
  'source-reconnected': { source: Source }
  'source-ended': { source: Source }
  'permission-change': PermissionChangeEvent
  error: Error
}

export type NoteTakerEventName = keyof NoteTakerEventMap

/** Public shape of the NoteTaker instance returned from `NoteTaker(config)`. */
export interface NoteTakerInstance {
  startRecording(): Promise<void>
  stopRecording(): Promise<SessionResult>
  pause(): void
  resume(): void
  getStatus(): Status

  /**
   * Non-destructive check of every permission the SDK cares about.
   * Never triggers an OS prompt.
   */
  checkPermissions(): Promise<PermissionsSnapshot>

  /**
   * Actively requests permission for the given sources, triggering
   * OS prompts on the first run. Defaults to requesting both
   * microphone and systemAudio. Resolves with the post-request status;
   * does NOT throw on denial — inspect the returned status to decide.
   */
  requestPermissions(permissions?: Permission[]): Promise<PermissionsSnapshot>

  on<E extends NoteTakerEventName>(
    event: E,
    handler: (payload: NoteTakerEventMap[E]) => void,
  ): void
  off<E extends NoteTakerEventName>(
    event: E,
    handler: (payload: NoteTakerEventMap[E]) => void,
  ): void
}
