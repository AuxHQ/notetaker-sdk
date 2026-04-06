/**
 * NoteTaker factory — the orchestrator that glues capture and providers.
 *
 * Responsibilities:
 *   - Acquire system + mic streams
 *   - Open a dedicated provider connection per source
 *   - Pipe opus chunks from each recorder into its matching connection
 *   - Handle mic device-change events by reconnecting just the mic
 *   - Track session state and collect transcripts for the final result
 *   - Emit typed events
 */

import type { Provider } from './providers/base.js'
import { deepgramProvider } from './providers/deepgram.js'
import {
  acquireMicStream,
  acquireSystemStream,
  stopStream,
} from './capture/streams.js'
import {
  createChunkRecorder,
  type ChunkRecorder,
} from './capture/recorder.js'
import { createMicGate, type MicGate } from './capture/mic-gate.js'
import { onDeviceChange, onTrackEnded } from './capture/device-watcher.js'
import {
  checkPermissions as checkPermissionsImpl,
  requestPermissions as requestPermissionsImpl,
  watchPermissions,
} from './permissions.js'
import { TypedEmitter } from './emitter.js'
import type {
  NoteTakerConfig,
  NoteTakerEventMap,
  NoteTakerInstance,
  SessionResult,
  Source,
  Status,
  TranscriptEvent,
} from './types.js'

interface SourceState {
  stream: MediaStream | null
  recorder: ChunkRecorder | null
  connection: import('./providers/base.js').ProviderConnection | null
  unwatchTrackEnd: (() => void) | null
}

function getProvider(name: string): Provider {
  switch (name) {
    case 'deepgram':
      return deepgramProvider
    default:
      throw new Error(`[notetaker-sdk] unknown provider: ${name}`)
  }
}

export function createNoteTaker(config: NoteTakerConfig): NoteTakerInstance {
  // -- Validate config -----------------------------------------------------
  if (!config?.transcription?.apiKey) {
    throw new Error('[notetaker-sdk] transcription.apiKey is required')
  }
  if (!config.transcription.provider) {
    throw new Error('[notetaker-sdk] transcription.provider is required')
  }

  const sources: Source[] = config.sources ?? ['system', 'microphone']
  const autoReconnectMic = config.autoReconnectMic ?? true
  const chunkIntervalMs = config.chunkIntervalMs ?? 250
  const micConfig = config.mic ?? {}
  const micGateConfig = config.micGate

  const provider = getProvider(config.transcription.provider)
  const emitter = new TypedEmitter<NoteTakerEventMap>()

  // Start watching permission changes immediately so consumers get
  // 'permission-change' events as soon as they attach a listener.
  watchPermissions((permission, state) => {
    emitter.emit('permission-change', { permission, state })
  })

  // -- Mutable session state ----------------------------------------------
  let status: Status = 'idle'
  let startedAt = 0
  let endedAt = 0
  let unwatchDeviceChange: (() => void) | null = null
  let reconnectingMic = false
  let micGate: MicGate | null = null

  const transcripts: Record<Source, TranscriptEvent[]> = {
    system: [],
    microphone: [],
  }

  const state: Record<Source, SourceState> = {
    system: { stream: null, recorder: null, connection: null, unwatchTrackEnd: null },
    microphone: { stream: null, recorder: null, connection: null, unwatchTrackEnd: null },
  }

  // -- Helpers ------------------------------------------------------------
  function setStatus(next: Status): void {
    if (status === next) return
    status = next
    emitter.emit('status', next)
  }

  function recordTranscript(source: Source, text: string, isFinal: boolean): void {
    const event: TranscriptEvent = {
      source,
      text,
      isFinal,
      timestamp: Date.now(),
    }
    transcripts[source].push(event)
    emitter.emit('transcript', event)
  }

  async function acquireStreamFor(source: Source): Promise<MediaStream> {
    return source === 'system'
      ? acquireSystemStream()
      : acquireMicStream(micConfig)
  }

  async function startSource(source: Source): Promise<void> {
    const stream = await acquireStreamFor(source)
    state[source].stream = stream

    const connection = await provider.connect(config.transcription, {
      onTranscript: (text, isFinal) => recordTranscript(source, text, isFinal),
      onError: err => emitter.emit('error', err),
      onClose: () => {
        // We only care about unexpected closes while still recording.
      },
    })
    state[source].connection = connection

    // Use a fresh MediaStream holding only the audio tracks — this matches
    // what the reference implementation does and avoids MediaRecorder picking
    // up any unexpected video tracks from getDisplayMedia.
    let recorderInput = new MediaStream(stream.getAudioTracks())

    // If we're starting the mic and system audio is already live, route
    // the mic through a system-audio-aware gate so remote-party bleed
    // from the speakers gets ducked before it reaches the recorder.
    if (
      source === 'microphone' &&
      sources.includes('system') &&
      state.system.stream &&
      micGateConfig !== false
    ) {
      micGate?.stop()
      micGate = createMicGate(
        state.system.stream,
        recorderInput,
        micGateConfig || undefined,
      )
      recorderInput = micGate.stream
    }

    state[source].recorder = createChunkRecorder(
      recorderInput,
      buffer => connection.send(buffer),
      chunkIntervalMs,
    )

    // Only the mic triggers auto-reconnect; system audio track endings are
    // effectively unrecoverable (the user stopped sharing).
    if (source === 'microphone' && autoReconnectMic) {
      state[source].unwatchTrackEnd = onTrackEnded(stream, () => {
        if (status === 'recording') void reconnectMic()
      })
    } else {
      state[source].unwatchTrackEnd = onTrackEnded(stream, () => {
        emitter.emit('source-ended', { source })
      })
    }
  }

  function teardownSource(source: Source): void {
    const s = state[source]
    s.unwatchTrackEnd?.()
    s.unwatchTrackEnd = null
    s.recorder?.stop()
    s.recorder = null
    s.connection?.close()
    s.connection = null
    stopStream(s.stream)
    s.stream = null

    // Tearing down the mic or system invalidates the gate either way
    // (the gate holds references to both source streams).
    if (source === 'microphone' || source === 'system') {
      micGate?.stop()
      micGate = null
    }
  }

  async function reconnectMic(): Promise<void> {
    if (reconnectingMic || status !== 'recording') return
    if (!sources.includes('microphone')) return
    reconnectingMic = true

    try {
      // Tear down the mic side only — keep system audio untouched.
      teardownSource('microphone')
      await startSource('microphone')
      emitter.emit('source-reconnected', { source: 'microphone' })
    } catch (err) {
      emitter.emit(
        'error',
        err instanceof Error ? err : new Error(String(err)),
      )
      emitter.emit('source-ended', { source: 'microphone' })
    } finally {
      reconnectingMic = false
    }
  }

  // -- Public methods -----------------------------------------------------
  async function startRecording(): Promise<void> {
    if (status === 'recording' || status === 'connecting') {
      throw new Error('[notetaker-sdk] already recording')
    }

    // Reset session-scoped state.
    transcripts.system = []
    transcripts.microphone = []
    startedAt = 0
    endedAt = 0

    setStatus('connecting')

    try {
      // Start system first so the mic gate (which needs a live system
      // stream as its reference) can attach when the mic comes up.
      // Non-mic/system sources still start in parallel for speed.
      const ordered: Source[] = []
      if (sources.includes('system')) ordered.push('system')
      if (sources.includes('microphone')) ordered.push('microphone')
      for (const source of ordered) await startSource(source)

      if (autoReconnectMic && sources.includes('microphone')) {
        unwatchDeviceChange = onDeviceChange(() => {
          if (status === 'recording') void reconnectMic()
        })
      }

      startedAt = Date.now()
      setStatus('recording')
    } catch (err) {
      // Tear down anything we managed to start before the failure.
      for (const source of sources) teardownSource(source)
      setStatus('error')
      const error = err instanceof Error ? err : new Error(String(err))
      emitter.emit('error', error)
      throw error
    }
  }

  async function stopRecording(): Promise<SessionResult> {
    if (status === 'idle' || status === 'stopped') {
      // Return an empty result rather than throwing — idempotent stop is nicer.
      return {
        durationMs: 0,
        startedAt: startedAt || Date.now(),
        endedAt: endedAt || Date.now(),
        transcripts: {
          system: [...transcripts.system],
          microphone: [...transcripts.microphone],
        },
      }
    }

    unwatchDeviceChange?.()
    unwatchDeviceChange = null

    for (const source of sources) teardownSource(source)

    endedAt = Date.now()
    setStatus('stopped')

    return {
      durationMs: Math.max(0, endedAt - startedAt),
      startedAt,
      endedAt,
      transcripts: {
        system: [...transcripts.system],
        microphone: [...transcripts.microphone],
      },
    }
  }

  function pause(): void {
    if (status !== 'recording') return
    for (const source of sources) state[source].recorder?.pause()
    setStatus('paused')
  }

  function resume(): void {
    if (status !== 'paused') return
    for (const source of sources) state[source].recorder?.resume()
    setStatus('recording')
  }

  return {
    startRecording,
    stopRecording,
    pause,
    resume,
    getStatus: () => status,
    checkPermissions: () => checkPermissionsImpl(),
    requestPermissions: perms => requestPermissionsImpl(perms),
    on: (event, handler) => emitter.on(event, handler),
    off: (event, handler) => emitter.off(event, handler),
  }
}
