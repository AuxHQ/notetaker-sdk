/**
 * Permission helpers (renderer side).
 *
 * Two permissions are relevant:
 *
 *   1. `microphone`   — standard WebRTC mic permission. Fully observable
 *                       via `navigator.permissions.query` in Chromium.
 *
 *   2. `systemAudio`  — macOS "Screen & System Audio Recording" on 13+,
 *                       implicitly granted on Windows / Linux. There is
 *                       no standard Permissions API entry for it, so we
 *                       track it heuristically: unknown until the first
 *                       check, then granted/denied based on whether we
 *                       can successfully acquire a loopback stream.
 *
 * For authoritative macOS state, consumers should call the main-process
 * helper `NoteTaker.getMediaAccessStatus()` from `notetaker-sdk/main`,
 * which wraps Electron's `systemPreferences.getMediaAccessStatus('screen')`.
 */

import type { Permission, PermissionState, PermissionsSnapshot } from './types'

type QueryState = 'granted' | 'denied' | 'prompt'

interface CachedState {
  systemAudio: PermissionState
}

const cache: CachedState = {
  systemAudio: 'unknown',
}

/**
 * Best-effort check of the current microphone permission.
 * Returns 'unknown' on browsers without the Permissions API.
 */
async function checkMicrophone(): Promise<PermissionState> {
  try {
    // The Permissions API uses the type literal 'microphone'.
    const result = await navigator.permissions.query({
      name: 'microphone' as PermissionName,
    })
    return permissionStateFromQuery(result.state)
  } catch {
    return 'unknown'
  }
}

function permissionStateFromQuery(state: QueryState | string): PermissionState {
  // The Permissions API returns 'granted' | 'denied' | 'prompt'.
  if (state === 'granted' || state === 'denied' || state === 'prompt') {
    return state
  }
  return 'unknown'
}

/**
 * Queries the current status of every permission the SDK cares about.
 * This is non-destructive — it does not open any streams or trigger any
 * OS prompts.
 */
export async function checkPermissions(): Promise<PermissionsSnapshot> {
  const microphone = await checkMicrophone()
  return {
    microphone,
    systemAudio: cache.systemAudio,
  }
}

/**
 * Actively requests permission for one or more sources. For each
 * requested permission we briefly acquire the relevant stream (which
 * triggers the OS prompt on the first run) and immediately release it.
 *
 * Returns the post-request status. Does NOT throw on denial — callers
 * should inspect the returned status to decide what to do.
 */
export async function requestPermissions(
  permissions: Permission[] = ['microphone', 'systemAudio']
): Promise<PermissionsSnapshot> {
  if (permissions.includes('microphone')) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      stream.getTracks().forEach((t) => t.stop())
    } catch {
      // Will surface as 'denied' on the subsequent checkPermissions call.
    }
  }

  if (permissions.includes('systemAudio')) {
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        audio: true,
        video: false,
      })
      // Electron's loopback handler doesn't throw on macOS denial —
      // it returns a stream whose audio track has readyState "ended"
      // instead of "live". Check the track state to distinguish.
      const tracks = stream.getAudioTracks()
      const granted =
        tracks.length > 0 && tracks[0]!.readyState === 'live'
      stream.getTracks().forEach((t) => t.stop())
      cache.systemAudio = granted ? 'granted' : 'denied'
    } catch {
      cache.systemAudio = 'denied'
    }
  }

  return checkPermissions()
}

/**
 * Subscribes to permission changes. Wires up the Permissions API
 * `onchange` for microphone. `systemAudio` changes are only detected
 * when the consumer calls `requestPermissions` or `startRecording`.
 *
 * Returns an unsubscribe function.
 */
export function watchPermissions(
  onChange: (permission: Permission, state: PermissionState) => void
): () => void {
  let disposed = false
  let micStatus: QueryState | null = null

  const handleMicChange = () => {
    if (disposed || !micStatus) return
    onChange('microphone', permissionStateFromQuery(micStatus))
  }

  ;(async () => {
    try {
      const result = await navigator.permissions.query({
        name: 'microphone' as PermissionName,
      })
      if (disposed) return
      micStatus = result.state as QueryState
      result.addEventListener?.('change', () => {
        micStatus = result.state as QueryState
        handleMicChange()
      })
    } catch {
      // Permissions API unsupported — silently no-op.
    }
  })()

  return () => {
    disposed = true
  }
}
