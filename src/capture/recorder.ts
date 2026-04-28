/**
 * Thin wrapper around MediaRecorder that emits opus chunks at a fixed cadence.
 */

export interface ChunkRecorder {
  stop(): void
  pause(): void
  resume(): void
}

/**
 * Wraps a MediaStream in a MediaRecorder producing audio/webm;codecs=opus
 * chunks every `intervalMs` milliseconds. The first chunk carries the WebM
 * header, so callers MUST be ready to consume chunks before calling this.
 */
export function createChunkRecorder(
  stream: MediaStream,
  onChunk: (buffer: ArrayBuffer) => void,
  intervalMs: number,
  onError?: (err: Error) => void
): ChunkRecorder {
  const rec = new MediaRecorder(stream, {
    mimeType: 'audio/webm;codecs=opus',
  })

  rec.ondataavailable = async ({ data }) => {
    try {
      if (data.size > 0) onChunk(await data.arrayBuffer())
    } catch (err) {
      onError?.(err instanceof Error ? err : new Error(String(err)))
    }
  }

  rec.onerror = () => {
    onError?.(new Error('MediaRecorder error'))
  }

  rec.start(intervalMs)

  return {
    stop() {
      if (rec.state !== 'inactive') rec.stop()
    },
    pause() {
      if (rec.state === 'recording') rec.pause()
    },
    resume() {
      if (rec.state === 'paused') rec.resume()
    },
  }
}
