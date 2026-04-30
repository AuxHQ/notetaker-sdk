# notetaker-sdk

A lightweight Electron SDK for capturing system audio and microphone audio, streaming both to a transcription provider (Deepgram today, AssemblyAI next) in real time, and detecting active meetings on the system.

Built on Electron's native `desktopCapturer` + `getDisplayMedia` loopback pipeline and macOS CoreAudio FFI — no native binaries, no virtual audio devices, no background daemons. Works on macOS and Windows out of the box.

## Why this exists

If you're building a meeting notetaker, an internal call-review tool, or anything that needs reliable live transcripts of what's playing on a user's computer plus what they're saying into their mic — this is for you. Drop in your transcription provider key, call `startRecording()`, and listen for transcript events.

## Quick start

The bare minimum to go from zero to live transcripts.

```bash
npm install notetaker-sdk
```

**Main process** (`main.js`):

```js
const { app, session } = require('electron')
const NoteTaker = require('notetaker-sdk/main')

app.whenReady().then(() => {
  NoteTaker.registerHandler(session.defaultSession)
})
```

**Renderer process**:

```js
import NoteTaker from 'notetaker-sdk'

const notetaker = NoteTaker({
  transcription: {
    provider: 'deepgram',
    apiKey: process.env.DEEPGRAM_KEY,
  },
})

notetaker.on('transcript', ({ source, text, isFinal }) => {
  if (isFinal) console.log(`[${source}] ${text}`)
})

await notetaker.startRecording()
// ...later
await notetaker.stopRecording()
```

That's it. By default the SDK captures both system audio and microphone, mixes them into a single multichannel stream, auto-reconnects the mic on device changes, gates the mic when system audio would cause echo, and streams to Deepgram's `nova-3` model. Read on for the full config, events, methods, and platform-specific gotchas.

## What you get

- Real-time transcripts from system audio and microphone, as separate labelled streams via a single multichannel provider connection
- **Mic gate** — automatic system-audio-aware gating that prevents the remote party's voice (playing through speakers and bleeding into the mic) from being transcribed twice. Tunable threshold, release time, and ramp time; or disable entirely
- **Meeting detector** — passive macOS CoreAudio monitor that detects when any app starts using the microphone and identifies which app it is (Zoom, Teams, Chrome, etc.). Runs in the main process with no child processes or Swift binaries
- Automatic mic reconnection when the user switches devices mid-recording (Bluetooth headset, AirPods, etc.)
- Resilient provider connection with configurable exponential-backoff reconnects, keepalive heartbeats, and silent-disconnect detection
- Bring-your-own-key for Deepgram (AssemblyAI coming)
- Optional custom provider URL, so you can point the SDK at your own backend proxy
- TypeScript types, ESM + CJS builds, zero native dependencies
- Works on macOS 11+ and Windows 10+
- Deepgram options are a **direct passthrough** — anything the Deepgram Live API accepts, you can pass

## Requirements

- Electron 39 or later
- Node 18 or later
- A Deepgram API key (get one at deepgram.com)
- [koffi](https://koffi.dev/) as a peer dependency (only required for the meeting detector on macOS — the recording pipeline itself has no native dependencies)
- On macOS:
  - The app must be signed with the `com.apple.security.device.audio-input` entitlement for mic access. The example repo has a working `entitlements.mac.plist` you can copy.
  - The app's `Info.plist` **must** include an `NSAudioCaptureUsageDescription` key. Starting in Electron 39, Chromium uses Apple's CoreAudio Tap API for desktop audio capture on macOS, and without this Info.plist key audio capture will silently fail with an empty track. The `plist` string you provide is shown to the user in the OS permission prompt.

## Install

```bash
npm install notetaker-sdk
```

## Setup (two steps)

### 1. Main process

In your Electron main process, register the system audio handler once, when the app is ready. This is what unlocks loopback audio capture.

```js
// main.js
const { app, BrowserWindow, session } = require('electron')
const NoteTaker = require('notetaker-sdk/main')

app.whenReady().then(() => {
  NoteTaker.registerHandler(session.defaultSession)

  const win = new BrowserWindow({
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  })
  win.loadURL('http://localhost:5173')
})
```

That's the entire main-process change. Under the hood it calls `setDisplayMediaRequestHandler` with `{ audio: 'loopback' }`, which is the one line of Electron glue that makes system audio work.

### 2. Renderer process

In your renderer (React, vanilla JS, whatever), import the SDK, pass your Deepgram key, and subscribe to transcript events.

```js
import NoteTaker from 'notetaker-sdk'

const notetaker = NoteTaker({
  transcription: {
    provider: 'deepgram',
    apiKey: process.env.DEEPGRAM_KEY,
    // `options` is a direct passthrough to the Deepgram Live API.
    // Any query parameter Deepgram supports can go here — the SDK
    // does not filter, rename, or validate these fields.
    options: {
      model: 'nova-3',
      language: 'multi',
      smart_format: true,
      interim_results: true,
      endpointing: 300,
      punctuate: true,
      diarize: false,
    },
  },
  sources: ['system', 'microphone'],
  autoReconnectMic: true,
})

notetaker.on('transcript', ({ source, text, isFinal, timestamp }) => {
  console.log(`[${source}] ${isFinal ? 'final' : 'interim'}: ${text}`)
})

notetaker.on('status', (status) => {
  console.log('status:', status) // 'idle' | 'connecting' | 'recording' | 'stopped' | 'error'
})

notetaker.on('error', (err) => {
  console.error('notetaker error:', err)
})

notetaker.on('source-changed', ({ source }) => {
  console.log(`${source} device swapped`)
})

notetaker.on('reconnecting', ({ attempt, maxAttempts }) => {
  console.log(`Reconnecting (${attempt}/${maxAttempts})…`)
})

// Start
await notetaker.startRecording()

// ...later
const session = await notetaker.stopRecording()
console.log(session)
// {
//   durationMs: 127540,
//   startedAt: 1712345678901,
//   endedAt:   1712345806441,
//   transcripts: {
//     system:     [{ text, timestamp, isFinal }, ...],
//     microphone: [{ text, timestamp, isFinal }, ...],
//   },
// }
```

That's the whole API. Five lines to a live transcript, one line to stop.

## Using a custom provider URL

By default, the SDK connects directly to the provider's public WebSocket endpoint (e.g. `wss://api.deepgram.com/v1/listen`). If you'd rather route audio through your own backend — to keep your provider key off the client, add auth, log sessions, or rewrite options server-side — pass a `providerUrl`:

```js
const notetaker = NoteTaker({
  transcription: {
    provider: 'deepgram',
    apiKey: process.env.DEEPGRAM_KEY, // still required; sent as the subprotocol token
    providerUrl: 'wss://your-backend.example.com/transcribe', // optional
    options: { model: 'nova-3', language: 'multi' },
  },
})
```

When `providerUrl` is set, the SDK opens its WebSocket against that URL instead of the default. The wire format is unchanged — your backend is expected to forward opus chunks upstream and forward provider messages back downstream. If you want to keep the API key entirely server-side, you can pass a dummy value for `apiKey` and have your proxy inject the real one.

## Provider options

The `transcription.options` object is a direct passthrough to the underlying provider. The SDK does not rename keys, does not camelCase them, does not validate them, and does not maintain its own allowlist — whatever the provider's API accepts today, you can pass today. This means when the provider ships a new flag, you don't need to wait for an SDK release to use it.

### Deepgram

For `provider: 'deepgram'`, everything in `options` is forwarded verbatim as query parameters on the Deepgram Live WebSocket URL. Field names must match Deepgram's documented query parameter names exactly (snake_case, e.g. `smart_format` not `smartFormat`). Typos silently do nothing — Deepgram just ignores unknown parameters, so double-check your field names.

For the full list of supported options, see the **[Deepgram Live API reference](https://developers.deepgram.com/reference/speech-to-text-api/listen-streaming)**.

```js
transcription: {
  provider: 'deepgram',
  apiKey: process.env.DEEPGRAM_KEY,
  options: {
    model: 'nova-3',
    language: 'multi',
    smart_format: true,
    interim_results: true,
    endpointing: 300,
    punctuate: true,
    diarize: true,
    utterances: true,
    keywords: ['Mili', 'RIA', 'fiduciary'],
  },
}
```

Array values like `keywords` are serialized the same way Deepgram's own REST client does (repeated query params).

### AssemblyAI

Coming in v1.1.

## Configuration reference

```ts
NoteTaker({
  transcription: {
    provider: 'deepgram',        // required
    apiKey: string,              // required
    providerUrl?: string,        // optional — override the default provider WebSocket URL.
                                 // Accepts a base wss origin (e.g. 'wss://your-proxy.example.com')
                                 // or the full endpoint ('wss://your-proxy.example.com/v1/listen').
    options?: Record<string, any>, // passthrough — forwarded verbatim to Deepgram
                                   // as query params on the Live WebSocket URL.
                                   // Use exactly the field names Deepgram documents
                                   // (e.g. `smart_format`, `interim_results`, `endpointing`,
                                   // `model`, `language`, `punctuate`, `diarize`, etc.).
                                   // The SDK does not transform or validate these.
    reconnect?: {
      maxAttempts?: number,      // default 8 — exponential backoff between attempts
      initialDelayMs?: number,   // default 1000
      maxDelayMs?: number,       // default 15000
      healthTimeoutMs?: number,  // default 15000 — silence = dead socket → reconnect. 0 to disable.
      keepaliveIntervalMs?: number, // default 8000 — must be < Deepgram's 10s idle timeout
    },
  },
  sources?: ('system' | 'microphone')[], // default ['system', 'microphone']
  mic?: {
    echoCancellation?: boolean,  // default true
    noiseSuppression?: boolean,  // default true
    autoGainControl?: boolean,   // default true
    deviceId?: string,           // default: system default
  },
  micGate?: {                    // only active when both sources are in use
    threshold?: number,          // default 0.01 — system-audio RMS above which the mic is gated
    releaseMs?: number,          // default 250  — how long system audio must be quiet before reopening
    rampMs?: number,             // default 15   — gain ramp time to avoid audible clicks
    sampleIntervalMs?: number,   // default 20   — RMS sampling rate (~50 Hz)
  } | false,                     // pass false to disable the mic gate entirely
  autoReconnectMic?: boolean,    // default true
  chunkIntervalMs?: number,      // default 250
})
```

## Events

| Event | Payload | Fires when |
|---|---|---|
| `transcript` | `{ source, text, isFinal, timestamp, speaker?, channel? }` | Provider returns a transcript chunk. `speaker` is present when `diarize: true`. `channel` mirrors `source` as a raw index. |
| `status` | `'idle' \| 'connecting' \| 'recording' \| 'paused' \| 'stopped' \| 'error'` | Session state changes |
| `reconnecting` | `{ attempt, maxAttempts }` | Provider reconnect attempt started (1-indexed). Useful for UI like "Reconnecting (2/8)…" |
| `reconnected` | — | Provider connection restored after a reconnect |
| `source-changed` | `{ source }` | A capture source's device hot-swapped mid-session (e.g. AirPods removed → built-in mic). The replacement is wired in transparently. |
| `source-ended` | `{ source }` | A source stream ended and couldn't be recovered. Recording continues with remaining sources. |
| `session-ended` | — | Provider gave up after exhausting all reconnect attempts |
| `permission-change` | `{ permission, state }` | Microphone permission state changed (tracked via the Permissions API) |
| `error` | `Error` | Anything went wrong |

## Methods

- `startRecording(): Promise<void>` — acquires streams, opens transcription sockets, starts streaming
- `stopRecording(): Promise<SessionResult>` — flushes, closes sockets, stops tracks, returns the full session
- `pause(): void` — pauses the `MediaRecorder` without dropping the transcription socket, so resume picks up on the same session
- `resume(): void` — resumes a paused session
- `getStatus(): Status` — current state
- `checkPermissions(): Promise<PermissionsSnapshot>` — non-destructive snapshot of mic + system audio permission state. Never triggers an OS prompt.
- `requestPermissions(permissions?): Promise<PermissionsSnapshot>` — actively requests the given permissions (defaults to both), triggering OS prompts on first run. Does not throw on denial; inspect the returned snapshot.
- `on(event, handler) / off(event, handler)` — event subscription

## Permissions

NoteTaker tracks two permissions:

- `microphone` — standard WebRTC mic access, fully observable via the Permissions API.
- `systemAudio` — macOS "Screen & System Audio Recording" on 13+. There's no Permissions API entry for it, so the SDK tracks it heuristically: `unknown` until the first check, then `granted` / `denied` based on whether a loopback stream could be acquired.

```js
// Pre-flight check on app startup, before any recording UI is shown.
const snapshot = await notetaker.checkPermissions()
// → { microphone: 'granted' | 'denied' | 'prompt' | 'unknown',
//     systemAudio: 'granted' | 'denied' | 'unknown' }

if (snapshot.microphone !== 'granted' || snapshot.systemAudio !== 'granted') {
  // Trigger the OS prompts. Resolves with the post-request snapshot.
  await notetaker.requestPermissions(['microphone', 'systemAudio'])
}

notetaker.on('permission-change', ({ permission, state }) => {
  console.log(permission, state)
})
```

For authoritative macOS state (e.g. to distinguish `not-determined` from `denied` for screen recording), call the main-process helpers:

```js
const NoteTaker = require('notetaker-sdk/main')

NoteTaker.getMediaAccessStatus('microphone') // 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown'
NoteTaker.getMediaAccessStatus('screen')     // screen & system audio
await NoteTaker.requestMediaAccess('microphone') // → boolean
```

On Windows and Linux these return `'granted'` / `true` — no prompt is required.

## Meeting detector (main process)

The SDK includes a passive meeting detector that monitors macOS CoreAudio to detect when any app starts or stops using the microphone. It runs in the main process, uses [koffi](https://koffi.dev/) for zero-overhead FFI into CoreAudio's C API, and requires no child processes, Swift binaries, or developer tools.

On macOS 14+ (Sonoma) it also identifies **which app** is using the mic (Zoom, Teams, Chrome, etc.) via the per-process audio object list.

```js
const NoteTaker = require('notetaker-sdk/main')

const detector = NoteTaker.startMeetingDetection({
  debounceMs: 3000,    // mic must stay active this long before firing (default: 3000)
  cooldownMs: 10000,   // mic must stay silent this long before ending (default: 10000)
  pollIntervalMs: 2000, // CoreAudio polling interval (default: 2000)
})

detector.on('meeting-detected', ({ appName, pid }) => {
  console.log(`Meeting started in ${appName ?? 'unknown app'} (pid: ${pid})`)
})

detector.on('meeting-ended', () => {
  console.log('Meeting ended')
})

detector.on('error', (err) => {
  console.error('Detector error:', err)
})

// Stop monitoring when you're done.
detector.stop()
```

The detector uses a four-state machine (`Idle → Debouncing → Active → CoolingDown → Idle`) to filter out short mic blips (permission checks, notification sounds) and bridge brief muted segments so a single meeting isn't split into many start/stop pairs.

On non-macOS platforms, `startMeetingDetection` returns a no-op instance whose events never fire.

## How it works (under the hood)

1. The main process registers `setDisplayMediaRequestHandler` with `{ audio: 'loopback' }`, which tells Electron: when a renderer calls `getDisplayMedia`, return the system audio loopback.
2. The renderer calls `getDisplayMedia({ audio: true, video: false })` to get system audio, and `getUserMedia({ audio: true })` to get the mic.
3. Both streams are routed into a single `AudioContext` mixer that maps system audio to channel 0 (L) and microphone to channel 1 (R) of a stereo `MediaStream`.
4. The mixer's output feeds a single `MediaRecorder` producing `audio/webm; codecs=opus` chunks every 250ms, streamed over a single WebSocket to Deepgram with `multichannel: true`. Deepgram tags every result with a `channel_index`, so you always know whether a sentence came from the call or from the user's mouth.
5. When both sources are active, a system-audio-aware **mic gate** monitors the system channel's RMS level. When system audio is loud enough to bleed into the mic (speakers, not headphones), the gate ramps the mic channel's gain to zero, preventing duplicate transcriptions. The gate reopens after system audio stays quiet for a configurable release period.
6. A `devicechange` listener watches for mic device swaps. When one happens, the new mic stream is wired into the mixer graph behind the existing `MediaStream` destination — the `MediaRecorder` and WebSocket keep producing chunks with no interruption.

A single socket with multichannel output instead of two separate sockets means half the connection-management surface area (one keepalive, one health monitor, one reconnect loop) while still giving you per-source transcripts.

## Platform notes

**macOS** — System audio loopback works on macOS 13 and later out of the box, using Apple's CoreAudio Tap API (the default path in Electron 39+). No virtual audio device required. Runs on both Intel and Apple Silicon Macs — the capture path is pure Electron/Chromium, so there are no architecture-specific native binaries to worry about.

You **must** add an `NSAudioCaptureUsageDescription` key to your `Info.plist` — without it, Chromium's CoreAudio Tap path produces an empty audio track with no error. The value of the key is the human-readable reason shown to the user in the OS permission prompt.

If you need to support older macOS versions or the legacy Screen & System Audio Recording permission flow, you can opt out of the CoreAudio Tap path in your main process before `app.whenReady`:

```js
app.commandLine.appendSwitch('disable-features', 'MacCatapLoopbackAudioForScreenShare')
```

Mic permission is requested on first recording; handle the denial case in your UI.

**Windows** — Works on Windows 10 and 11 without any extra setup.

**Linux** — Untested. PRs welcome.

## Security

- Your Deepgram key lives in the renderer process by default. If that's a concern, set `transcription.providerUrl` to your own backend and inject the real key server-side.
- No audio is persisted to disk by the SDK. Chunks are streamed to the transcription provider and discarded.
- The SDK does not record video, does not take screenshots, and does not join meetings as a bot.

## Troubleshooting

**"No audio from system source"** — three things to check, in order:
1. `NoteTaker.registerHandler` is called in the main process before any `BrowserWindow` is created.
2. On macOS, your app's `Info.plist` includes `NSAudioCaptureUsageDescription`. Without this key, Electron 39's CoreAudio Tap path returns a silent track with no error thrown.
3. On macOS 13+, the user actually granted the audio capture prompt the first time it appeared. You can re-trigger it by toggling your app under System Settings → Privacy & Security → Screen & System Audio Recording.

**"Mic permission denied"** — on macOS, check your entitlements file includes `com.apple.security.device.audio-input`. On Windows, check Settings → Privacy → Microphone.

**"Transcripts cut off at the start"** — the SDK awaits the provider socket handshake before starting the recorder, so the webm header is never dropped. If you still see this, check your network latency to the provider (or your proxy).

**"Transcripts are duplicated between system and mic"** — this means system audio is bleeding into the mic (speakers instead of headphones). The SDK's mic gate handles this automatically when both sources are active — it monitors system audio RMS and mutes the mic channel when the remote party is talking. If you're still seeing duplicates, try lowering `micGate.threshold` (default `0.01`). You can also use headphones to eliminate the bleed entirely, or set `micGate: false` to disable the gate and rely on provider-side echo cancellation.

## Roadmap

- ~~v1.0 — Deepgram, system + mic capture, auto mic reconnect, pause/resume, custom `providerUrl`~~
- v1.0.x — Mic gate, mixer-based multichannel pipeline, resilient reconnects, meeting detector
- v1.1 — AssemblyAI provider
- v1.2 — Optional hosted backend with webhooks, session replay, speaker diarization across sources
- v1.3 — Saved audio files (opt-in), offline buffering with resumable uploads

## License

MIT
