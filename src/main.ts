/**
 * Main-process entry point.
 *
 * Usage:
 *   const NoteTaker = require('notetaker-sdk/main')
 *
 *   app.whenReady().then(() => {
 *     NoteTaker.registerHandler(session.defaultSession)
 *   })
 *
 * This file MUST NOT import anything that references `navigator`,
 * `MediaRecorder`, or DOM globals, or the main-process bundle will
 * crash when Electron loads it.
 */

// Minimal structural types for the Electron `Session` object we touch.
// We intentionally avoid a hard dependency on `electron` types so the
// package can be installed without the electron devDep at SDK build time.
interface DisplayMediaCallback {
  (result: { audio?: 'loopback' | 'loopbackWithMute'; video?: unknown }): void
}

interface DisplayMediaRequestHandler {
  (request: unknown, callback: DisplayMediaCallback): void
}

interface ElectronSession {
  setDisplayMediaRequestHandler(
    handler: DisplayMediaRequestHandler | null,
  ): void
}

// Track sessions we've already registered on so hot-reload / double-init
// doesn't blow up with "handler already registered" errors.
const registered = new WeakSet<ElectronSession>()

/**
 * Registers a `setDisplayMediaRequestHandler` on the given Electron session
 * that returns `{ audio: 'loopback' }` for every request. This is the one
 * line of main-process glue that unlocks system audio capture in the
 * renderer via `navigator.mediaDevices.getDisplayMedia`.
 *
 * Call this once, inside `app.whenReady().then(...)`, before any
 * `BrowserWindow` that needs system audio is created.
 *
 * @param session The Electron Session to register on. Pass
 *                `session.defaultSession` for the default case.
 */
function registerHandler(session: ElectronSession): void {
  if (!session || typeof session.setDisplayMediaRequestHandler !== 'function') {
    throw new Error(
      '[notetaker-sdk] registerHandler: expected an Electron Session object',
    )
  }

  if (registered.has(session)) return

  session.setDisplayMediaRequestHandler((_request, callback) => {
    callback({ audio: 'loopback' })
  })

  registered.add(session)
}

/**
 * Media access types understood by Electron's `systemPreferences`
 * methods on macOS. On Windows/Linux these are no-ops and we return
 * `'granted'` to keep the API cross-platform.
 */
type MediaType = 'microphone' | 'camera' | 'screen'
type MediaAccessStatus =
  | 'not-determined'
  | 'granted'
  | 'denied'
  | 'restricted'
  | 'unknown'

interface SystemPreferencesLike {
  getMediaAccessStatus(mediaType: MediaType): MediaAccessStatus
  askForMediaAccess?(mediaType: 'microphone' | 'camera'): Promise<boolean>
}

function loadSystemPreferences(): SystemPreferencesLike | null {
  try {
    // Lazy-require so unit tests without electron can still import this file.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron') as {
      systemPreferences?: SystemPreferencesLike
    }
    return electron.systemPreferences ?? null
  } catch {
    return null
  }
}

/**
 * Returns the authoritative macOS media-access status for the given
 * media type, as reported by `systemPreferences.getMediaAccessStatus`.
 * On Windows and Linux this always returns `'granted'`.
 */
function getMediaAccessStatus(mediaType: MediaType): MediaAccessStatus {
  if (process.platform !== 'darwin') return 'granted'
  const sp = loadSystemPreferences()
  if (!sp) return 'unknown'
  try {
    return sp.getMediaAccessStatus(mediaType)
  } catch {
    return 'unknown'
  }
}

/**
 * Prompts the user for microphone or camera access on macOS via
 * `systemPreferences.askForMediaAccess`. Resolves with `true` if access
 * is granted (and immediately `true` on non-macOS platforms).
 *
 * Note: there is no equivalent for `screen` — screen & system-audio
 * recording must be granted from System Settings. Use the renderer-side
 * `requestPermissions(['systemAudio'])` to trigger Electron's prompt via
 * `getDisplayMedia`.
 */
async function requestMediaAccess(
  mediaType: 'microphone' | 'camera',
): Promise<boolean> {
  if (process.platform !== 'darwin') return true
  const sp = loadSystemPreferences()
  if (!sp?.askForMediaAccess) return false
  try {
    return await sp.askForMediaAccess(mediaType)
  } catch {
    return false
  }
}

import { createMeetingDetector } from './meeting-detector.js'
import type { MeetingDetectorConfig, MeetingDetector } from './types.js'

/**
 * Starts passive microphone activity monitoring on macOS. Detects when
 * any app begins or stops using the microphone and emits
 * `meeting-detected` / `meeting-ended` events after debouncing.
 *
 * On non-macOS platforms the returned detector is a no-op whose events
 * never fire.
 *
 * @returns A `MeetingDetector` instance with `on`, `off`, and `stop`.
 */
function startMeetingDetection(
  config?: MeetingDetectorConfig,
): MeetingDetector {
  return createMeetingDetector(config)
}

const NoteTaker = {
  registerHandler,
  getMediaAccessStatus,
  requestMediaAccess,
  startMeetingDetection,
}

export default NoteTaker
