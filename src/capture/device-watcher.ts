/**
 * Device-change and track-ended watchers for the mic stream.
 *
 * We care about two signals that the mic needs to be re-acquired:
 *   1. A track on the current mic stream ends (device unplugged, BT drops).
 *   2. The OS reports a devicechange event (user switched to AirPods).
 *
 * Both converge onto the same `onChange` callback in the session layer.
 */

/**
 * Attaches an `ended` listener to every audio track in the stream.
 * Fires `onEnded` at most once, regardless of how many tracks end.
 */
export function onTrackEnded(
  stream: MediaStream,
  onEnded: () => void
): () => void {
  let fired = false
  const handler = () => {
    if (fired) return
    fired = true
    onEnded()
  }

  const tracks = stream.getAudioTracks()
  tracks.forEach((track) => track.addEventListener('ended', handler))

  return () => {
    tracks.forEach((track) => track.removeEventListener('ended', handler))
  }
}

/**
 * Subscribes to OS-level audio device changes. Returns an unsubscribe fn.
 */
export function onDeviceChange(handler: () => void): () => void {
  navigator.mediaDevices.addEventListener('devicechange', handler)
  return () => {
    navigator.mediaDevices.removeEventListener('devicechange', handler)
  }
}
