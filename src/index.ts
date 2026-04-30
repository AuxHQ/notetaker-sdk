/**
 * Renderer entry point.
 *
 * Usage:
 *   import NoteTaker from 'notetaker-sdk'
 *
 *   const notetaker = NoteTaker({
 *     transcription: { provider: 'deepgram', apiKey: '...' },
 *   })
 *
 *   notetaker.on('transcript', ({ text, isFinal }) => { ... })
 *   await notetaker.startRecording()
 */

import { createNoteTaker } from './session'
import type { NoteTakerConfig, NoteTakerInstance } from './types'

/**
 * Factory — call as `NoteTaker(config)`, NOT `new NoteTaker(config)`.
 */
const NoteTaker = (config: NoteTakerConfig): NoteTakerInstance =>
  createNoteTaker(config)

export default NoteTaker

// Re-export types for consumers who want to type their event handlers
// or config objects explicitly.
export type {
  NoteTakerConfig,
  NoteTakerInstance,
  TranscriptionConfig,
  DeepgramConfig,
  MicConfig,
  Source,
  Status,
  TranscriptEvent,
  SessionResult,
  ProviderOptions,
  NoteTakerEventMap,
  NoteTakerEventName,
  Permission,
  PermissionState,
  PermissionsSnapshot,
  PermissionChangeEvent,
  MeetingDetectorConfig,
  MeetingDetector,
  MeetingDetectorEventMap,
  MeetingDetectorEventName,
  MeetingInfo,
} from './types'
