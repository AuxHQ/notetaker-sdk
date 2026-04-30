/**
 * Public types for notetaker.
 */

import type { MicGateConfig } from './capture/mixer'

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
  /**
   * Which capture source this chunk came from. With the mixer-based
   * pipeline this is derived from the provider's per-channel result
   * (system → channel 0, microphone → channel 1) rather than a
   * dedicated socket per source.
   */
  source: Source
  text: string
  isFinal: boolean
  /** Wall-clock epoch millis when this chunk was received. */
  timestamp: number
  /** Speaker index from diarization (when `diarize: true`). */
  speaker?: number
  /**
   * Raw channel index reported by the provider when the upstream is
   * multichannel. Mirrors `source` but kept verbatim for callers that
   * want to render or log it directly.
   */
  channel?: number
}

/** Provider-specific options are passed through verbatim. */
export type ProviderOptions = Record<string, unknown>

export interface DeepgramConfig {
  provider: 'deepgram'
  apiKey: string
  /**
   * Override the default Deepgram WebSocket URL.
   * Useful for routing audio through your own backend proxy.
   *
   * Accepts either the base wss origin (e.g. `wss://your-proxy.example.com`)
   * or the full live endpoint URL (e.g. `wss://your-proxy.example.com/v1/listen`)
   * — a trailing `/v1/listen` is stripped automatically before being handed
   * to the Deepgram SDK.
   */
  providerUrl?: string
  /**
   * Direct passthrough to Deepgram Live API query parameters.
   * See https://developers.deepgram.com/reference/speech-to-text-api/listen-streaming
   */
  options?: ProviderOptions
  /**
   * Tuning knobs for the resilience layer that wraps the Deepgram socket.
   * All fields are optional — the defaults are sensible for typical
   * meeting-length sessions on residential internet.
   */
  reconnect?: {
    /**
     * How many provider reconnect attempts to make before giving up on the
     * source entirely. Defaults to 8. Backoff is exponential between attempts.
     */
    maxAttempts?: number
    /** Initial reconnect delay in ms. Defaults to 1000. */
    initialDelayMs?: number
    /** Cap on the reconnect delay in ms. Defaults to 15000. */
    maxDelayMs?: number
    /**
     * If we haven't heard *anything* from Deepgram for this many ms while
     * the session is active, we treat the socket as silently dead and
     * trigger a reconnect. Defaults to 15000.
     *
     * Set to `0` to disable the silent-disconnect heartbeat entirely.
     */
    healthTimeoutMs?: number
    /**
     * Interval in ms at which we send Deepgram a `KeepAlive` frame.
     * Must be lower than Deepgram's 10s server-side idle timeout.
     * Defaults to 8000.
     */
    keepaliveIntervalMs?: number
  }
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
  /**
   * Fired at the start of every reconnect attempt. `attempt` is
   * 1-indexed; `maxAttempts` mirrors the resolved reconnect config so
   * UIs can render messages like "Reconnecting (2/8)…" without peeking
   * at the session's internals. With the mixer-based pipeline a single
   * provider connection feeds all sources, so reconnects are no longer
   * per-source.
   */
  reconnecting: { attempt: number; maxAttempts: number }
  /** Provider connection has come back up after a reconnect attempt. */
  reconnected: undefined
  /**
   * Fired when a capture source's underlying device hot-swaps mid-session
   * (e.g. user yanks AirPods → built-in mic). The replacement is wired
   * into the mixer transparently; no recorder/socket restart happens.
   */
  'source-changed': { source: Source }
  /**
   * Fired when a source's stream ends and we couldn't recover it
   * (e.g. user stopped screen-sharing, or the mic device was removed and
   * no new device showed up). Recording continues with the remaining
   * sources; the channel that was lost goes silent.
   */
  'source-ended': { source: Source }
  /** Recording has bottomed out — provider gave up after exhausting retries. */
  'session-ended': undefined
  'permission-change': PermissionChangeEvent
  error: Error
}

export type NoteTakerEventName = keyof NoteTakerEventMap

// -- Meeting detector (main process) ----------------------------------------

export interface MeetingDetectorConfig {
  /**
   * How long (ms) the microphone must stay active before a
   * `meeting-detected` event is emitted. Prevents short blips
   * (permission checks, notification sounds) from triggering.
   * @default 3000
   */
  debounceMs?: number
  /**
   * How long (ms) the microphone must stay inactive before a
   * `meeting-ended` event is emitted. Bridges brief gaps in mic
   * usage (e.g. muted segments) so a single meeting isn't split
   * into many start/stop pairs.
   * @default 10000
   */
  cooldownMs?: number
  /**
   * How often (ms) to poll CoreAudio for mic usage state.
   * Lower values detect meetings faster but use slightly more CPU.
   * @default 2000
   */
  pollIntervalMs?: number
}

export interface MeetingInfo {
  /** Friendly app name (e.g. "Zoom", "Chrome"), or null if unidentifiable. */
  appName: string | null
  /** PID of the process using the mic, or null if unavailable. */
  pid: number | null
}

export type MeetingDetectorEventMap = {
  'meeting-detected': MeetingInfo
  'meeting-ended': undefined
  error: Error
}

export type MeetingDetectorEventName = keyof MeetingDetectorEventMap

export interface MeetingDetector {
  /** Whether a meeting is currently detected (includes the cooldown window). */
  readonly isActive: boolean
  on<E extends MeetingDetectorEventName>(
    event: E,
    handler: (payload: MeetingDetectorEventMap[E]) => void
  ): void
  off<E extends MeetingDetectorEventName>(
    event: E,
    handler: (payload: MeetingDetectorEventMap[E]) => void
  ): void
  stop(): void
}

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
    handler: (payload: NoteTakerEventMap[E]) => void
  ): void
  off<E extends NoteTakerEventName>(
    event: E,
    handler: (payload: NoteTakerEventMap[E]) => void
  ): void
}
