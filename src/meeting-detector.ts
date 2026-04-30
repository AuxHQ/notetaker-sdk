/**
 * Passive microphone activity detector (macOS only).
 *
 * Uses koffi (FFI) to call CoreAudio's C API directly from Node.js —
 * no child processes, no Swift binary, no developer tools required.
 *
 * Monitors `kAudioDevicePropertyDeviceIsRunningSomewhere` across all
 * input devices via an explicit four-state machine:
 *
 *   Idle ─(mic on)─▶ Debouncing ─(timer)─▶ Active ─(mic off)─▶ CoolingDown ─(timer)─▶ Idle
 *        ◀─(mic off)─              ◀─(mic on)──────────────────
 *
 * On non-macOS platforms `createMeetingDetector` returns a no-op
 * instance whose events never fire.
 */

import { execFileSync } from 'child_process'
import { TypedEmitter } from './emitter.js'
import type {
  MeetingDetector,
  MeetingDetectorConfig,
  MeetingDetectorEventMap,
  MeetingInfo,
} from './types.js'

// ---------------------------------------------------------------------------
// CoreAudio FourCC constants (big-endian multi-char literals)
// ---------------------------------------------------------------------------

const kAudioObjectSystemObject = 1
const kAudioHardwarePropertyDevices = 0x64657623 // 'dev#'
const kAudioDevicePropertyStreams = 0x73746d23 // 'stm#'
const kAudioDevicePropertyDeviceIsRunningSomewhere = 0x676f6e65 // 'gone'
const kAudioObjectPropertyScopeGlobal = 0x676c6f62 // 'glob'
const kAudioObjectPropertyScopeInput = 0x696e7074 // 'inpt'
const kAudioObjectPropertyElementMain = 0

// CoreAudio process-level constants (macOS 14+ / Sonoma)
const kAudioHardwarePropertyProcessObjectList = 0x70727323 // 'prs#'
const kAudioProcessPropertyPID = 0x70706964 // 'ppid'
const kAudioProcessPropertyIsRunningInput = 0x70697269 // 'piri'

// ---------------------------------------------------------------------------
// CoreAudio FFI bindings (lazy singleton — safe across multiple detectors)
// ---------------------------------------------------------------------------

interface CoreAudioAPI {
  getPropertyDataSize: (
    id: number,
    addr: object,
    qualSize: number,
    qual: null,
    outSize: Buffer,
  ) => number
  getPropertyData: (
    id: number,
    addr: object,
    qualSize: number,
    qual: null,
    ioSize: Buffer,
    outData: Buffer,
  ) => number
}

let _bindings: CoreAudioAPI | null = null
let _bindingsAttempted = false

function getCoreAudioBindings(): CoreAudioAPI {
  if (_bindingsAttempted) {
    if (!_bindings) throw new Error('CoreAudio bindings failed to load')
    return _bindings
  }
  _bindingsAttempted = true

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const koffi = require('koffi') as typeof import('koffi')

  const lib = koffi.load(
    '/System/Library/Frameworks/CoreAudio.framework/CoreAudio',
  )

  koffi.struct('AudioObjectPropertyAddress', {
    mSelector: 'uint32',
    mScope: 'uint32',
    mElement: 'uint32',
  })

  _bindings = {
    getPropertyDataSize: lib.func(
      'int AudioObjectGetPropertyDataSize(uint32, AudioObjectPropertyAddress*, uint32, void*, _Out_ uint32*)',
    ),
    getPropertyData: lib.func(
      'int AudioObjectGetPropertyData(uint32, AudioObjectPropertyAddress*, uint32, void*, _Inout_ uint32*, _Out_ void*)',
    ),
  }

  return _bindings
}

// ---------------------------------------------------------------------------
// Static property-address structs (reused every poll, never mutated)
// ---------------------------------------------------------------------------

const DEVICES_ADDR = {
  mSelector: kAudioHardwarePropertyDevices,
  mScope: kAudioObjectPropertyScopeGlobal,
  mElement: kAudioObjectPropertyElementMain,
}

const INPUT_STREAMS_ADDR = {
  mSelector: kAudioDevicePropertyStreams,
  mScope: kAudioObjectPropertyScopeInput,
  mElement: kAudioObjectPropertyElementMain,
}

const RUNNING_ADDR = {
  mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
  mScope: kAudioObjectPropertyScopeGlobal,
  mElement: kAudioObjectPropertyElementMain,
}

// ---------------------------------------------------------------------------
// Reusable scratch buffers (safe — single-threaded + synchronous FFI calls)
// ---------------------------------------------------------------------------

const _u32 = Buffer.alloc(4)
const _ioSize = Buffer.alloc(4)
const _streamSize = Buffer.alloc(4)
const _runSize = Buffer.alloc(4)
const _runVal = Buffer.alloc(4)

// ---------------------------------------------------------------------------
// Core query: "is any input device currently being used somewhere?"
// ---------------------------------------------------------------------------

function anyInputDeviceRunning(api: CoreAudioAPI): boolean {
  _u32.writeUInt32LE(0)
  if (api.getPropertyDataSize(kAudioObjectSystemObject, DEVICES_ADDR, 0, null, _u32) !== 0) {
    return false
  }

  const totalBytes = _u32.readUInt32LE()
  if (totalBytes === 0) return false

  const deviceCount = totalBytes / 4
  _ioSize.writeUInt32LE(totalBytes)
  const devicesBuf = Buffer.alloc(totalBytes)

  if (api.getPropertyData(kAudioObjectSystemObject, DEVICES_ADDR, 0, null, _ioSize, devicesBuf) !== 0) {
    return false
  }

  for (let i = 0; i < deviceCount; i++) {
    const deviceId = devicesBuf.readUInt32LE(i * 4)

    // Skip devices without input streams (output-only devices).
    _streamSize.writeUInt32LE(0)
    if (api.getPropertyDataSize(deviceId, INPUT_STREAMS_ADDR, 0, null, _streamSize) !== 0) continue
    if (_streamSize.readUInt32LE() === 0) continue

    // Check if something — any process — is actively using this input device.
    _runSize.writeUInt32LE(4)
    _runVal.writeUInt32LE(0)
    api.getPropertyData(deviceId, RUNNING_ADDR, 0, null, _runSize, _runVal)
    if (_runVal.readUInt32LE() !== 0) return true
  }

  return false
}

// ---------------------------------------------------------------------------
// Identify which app is using the mic (macOS 14+ / Sonoma)
// ---------------------------------------------------------------------------

const FRIENDLY_NAMES: Record<string, string> = {
  'zoom.us': 'Zoom',
  'Microsoft Teams': 'Teams',
  'Microsoft Teams (work or school)': 'Teams',
  'Microsoft Teams classic': 'Teams',
  Slack: 'Slack',
  FaceTime: 'FaceTime',
  Discord: 'Discord',
  'Cisco Webex Meetings': 'Webex',
  webexmeetings: 'Webex',
  Skype: 'Skype',
  'Google Chrome': 'Chrome',
  'Google Chrome Canary': 'Chrome Canary',
  Arc: 'Arc',
  Safari: 'Safari',
  Firefox: 'Firefox',
  'Brave Browser': 'Brave',
  'Microsoft Edge': 'Edge',
  Opera: 'Opera',
  Vivaldi: 'Vivaldi',
  Signal: 'Signal',
  Loom: 'Loom',
  Around: 'Around',
  Tuple: 'Tuple',
  Krisp: 'Krisp',
  Riverside: 'Riverside',
  Descript: 'Descript',
}

function resolveProcessName(pid: number): string | null {
  try {
    const fullPath = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf8',
      timeout: 2000,
    }).trim()

    const appMatch = fullPath.match(/\/([^/]+)\.app\//)
    if (appMatch) return appMatch[1]

    const lastSlash = fullPath.lastIndexOf('/')
    return lastSlash >= 0 ? fullPath.slice(lastSlash + 1) : fullPath
  } catch {
    return null
  }
}

function friendlyName(rawName: string | null): string | null {
  if (!rawName) return null
  if (FRIENDLY_NAMES[rawName]) return FRIENDLY_NAMES[rawName]
  const lower = rawName.toLowerCase()
  for (const [key, value] of Object.entries(FRIENDLY_NAMES)) {
    if (lower === key.toLowerCase()) return value
  }
  return rawName
}

function getAppUsingMic(api: CoreAudioAPI): MeetingInfo {
  const result: MeetingInfo = { appName: null, pid: null }

  try {
    const PROCESS_LIST_ADDR = {
      mSelector: kAudioHardwarePropertyProcessObjectList,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain,
    }

    const sizeOut = Buffer.alloc(4)
    sizeOut.writeUInt32LE(0)
    if (api.getPropertyDataSize(kAudioObjectSystemObject, PROCESS_LIST_ADDR, 0, null, sizeOut) !== 0) {
      return result
    }

    const totalBytes = sizeOut.readUInt32LE()
    if (totalBytes === 0) return result

    const processCount = totalBytes / 4
    const ioSize = Buffer.alloc(4)
    ioSize.writeUInt32LE(totalBytes)
    const processBuf = Buffer.alloc(totalBytes)

    if (api.getPropertyData(kAudioObjectSystemObject, PROCESS_LIST_ADDR, 0, null, ioSize, processBuf) !== 0) {
      return result
    }

    const IS_RUNNING_INPUT_ADDR = {
      mSelector: kAudioProcessPropertyIsRunningInput,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain,
    }

    const PID_ADDR = {
      mSelector: kAudioProcessPropertyPID,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain,
    }

    const runSize = Buffer.alloc(4)
    const runVal = Buffer.alloc(4)
    const pidSize = Buffer.alloc(4)
    const pidVal = Buffer.alloc(4)

    for (let i = 0; i < processCount; i++) {
      const processId = processBuf.readUInt32LE(i * 4)

      runSize.writeUInt32LE(4)
      runVal.writeUInt32LE(0)
      if (api.getPropertyData(processId, IS_RUNNING_INPUT_ADDR, 0, null, runSize, runVal) !== 0) continue
      if (runVal.readUInt32LE() === 0) continue

      pidSize.writeUInt32LE(4)
      pidVal.writeInt32LE(0)
      if (api.getPropertyData(processId, PID_ADDR, 0, null, pidSize, pidVal) !== 0) continue
      const pid = pidVal.readInt32LE()

      if (pid <= 0 || pid === process.pid) continue

      const name = friendlyName(resolveProcessName(pid))
      if (name) return { appName: name, pid }
    }
  } catch {
    // Pre-Sonoma or unexpected failure — fall through with nulls.
  }

  return result
}

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

const enum State {
  /** No meeting, no pending transitions. */
  Idle,
  /** Mic went active — waiting for debounce to confirm a real meeting. */
  Debouncing,
  /** Meeting confirmed and ongoing. */
  Active,
  /** Mic went silent during a meeting — waiting before declaring it over. */
  CoolingDown,
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createMeetingDetector(
  config: MeetingDetectorConfig = {},
): MeetingDetector {
  const debounceMs = config.debounceMs ?? 3_000
  const cooldownMs = config.cooldownMs ?? 10_000
  const pollIntervalMs = config.pollIntervalMs ?? 2_000
  const emitter = new TypedEmitter<MeetingDetectorEventMap>()

  // Non-macOS stub — events are wired but will never fire.
  if (process.platform !== 'darwin') {
    return {
      get isActive() { return false },
      on: (e, h) => emitter.on(e, h),
      off: (e, h) => emitter.off(e, h),
      stop: () => {},
    }
  }

  let api: CoreAudioAPI
  try {
    api = getCoreAudioBindings()
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err))
    setTimeout(() => emitter.emit('error', error), 0)
    return {
      get isActive() { return false },
      on: (e, h) => emitter.on(e, h),
      off: (e, h) => emitter.off(e, h),
      stop: () => {},
    }
  }

  let state: State = State.Idle
  let timer: ReturnType<typeof setTimeout> | null = null
  let pollHandle: ReturnType<typeof setInterval> | null = null
  let stopped = false

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function transition(micRunning: boolean): void {
    if (stopped) return

    switch (state) {
      case State.Idle:
        if (micRunning) {
          state = State.Debouncing
          timer = setTimeout(() => {
            timer = null
            if (stopped) return
            state = State.Active
            emitter.emit('meeting-detected', getAppUsingMic(api))
          }, debounceMs)
        }
        break

      case State.Debouncing:
        if (!micRunning) {
          clearTimer()
          state = State.Idle
        }
        break

      case State.Active:
        if (!micRunning) {
          state = State.CoolingDown
          timer = setTimeout(() => {
            timer = null
            if (stopped) return
            state = State.Idle
            emitter.emit('meeting-ended', undefined)
          }, cooldownMs)
        }
        break

      case State.CoolingDown:
        if (micRunning) {
          clearTimer()
          state = State.Active
        }
        break
    }
  }

  function poll(): void {
    try {
      transition(anyInputDeviceRunning(api))
    } catch (err) {
      emitter.emit('error', err instanceof Error ? err : new Error(String(err)))
    }
  }

  poll()
  pollHandle = setInterval(poll, pollIntervalMs)

  function stop(): void {
    if (stopped) return
    stopped = true
    clearTimer()
    if (pollHandle !== null) {
      clearInterval(pollHandle)
      pollHandle = null
    }
    emitter.removeAll()
  }

  const exitHandler = () => stop()
  process.on('exit', exitHandler)

  return {
    get isActive() {
      return state === State.Active || state === State.CoolingDown
    },
    on: (e, h) => emitter.on(e, h),
    off: (e, h) => emitter.off(e, h),
    stop() {
      process.removeListener('exit', exitHandler)
      stop()
    },
  }
}
