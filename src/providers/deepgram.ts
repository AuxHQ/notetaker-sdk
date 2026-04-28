/**
 * Deepgram Live API provider.
 *
 * Built on the official `@deepgram/sdk` v5+ live websocket client. The SDK
 * gives us typed message events, a `ReconnectingWebSocket` under the hood,
 * and dedicated send helpers (`sendMedia`, `sendKeepAlive`, `sendCloseStream`).
 * We deliberately disable the SDK's auto-reconnect (`reconnectAttempts: 0`)
 * because the session layer reconnects the recorder + provider together —
 * the MediaRecorder's webm initialization segment only ships in the first
 * chunk, so a socket reconnect WITHOUT a recorder restart would feed
 * Deepgram headerless opus that it silently drops.
 *
 * See: https://developers.deepgram.com/reference/speech-to-text-api/listen-streaming
 */

import { DeepgramClient } from '@deepgram/sdk'

import type { ProviderOptions } from '../types'
import type {
  Provider,
  ProviderConnection,
  ProviderConnectOptions,
} from './base'

const DEFAULT_OPTIONS: ProviderOptions = {
  model: 'nova-3',
  language: 'multi',
  smart_format: true,
  interim_results: true,
  endpointing: 300,
  encoding: 'opus',
}

const DEFAULT_KEEPALIVE_INTERVAL_MS = 8_000
const CONNECT_TIMEOUT_MS = 10_000
const CLOSE_FLUSH_MS = 1_500

/**
 * The SDK appends `/v1/listen` itself, so callers passing a full live URL
 * (the historical contract) get it stripped here. Trailing slashes are
 * normalized as well so `wss://host/` and `wss://host` behave the same.
 */
function deriveBaseUrl(providerUrl: string | undefined): string | undefined {
  if (!providerUrl) return undefined
  return providerUrl.replace(/\/+v1\/listen\/?$/i, '').replace(/\/+$/, '')
}

export const deepgramProvider: Provider = {
  async connect(
    config,
    { channels, onTranscript, onError, onClose }: ProviderConnectOptions
  ): Promise<ProviderConnection> {
    if (config.provider !== 'deepgram') {
      throw new Error(
        `deepgramProvider received unexpected provider: ${(config as { provider: string }).provider}`
      )
    }

    const merged: ProviderOptions = {
      ...DEFAULT_OPTIONS,
      ...(config.options ?? {}),
    }
    // Recorder produces webm/opus — never let callers override this.
    merged.encoding = 'opus'

    // Tell Deepgram about the channel layout so it returns per-channel
    // transcripts (each Results message carries `channel_index`). We
    // only flip multichannel on for true stereo input — passing it with
    // a mono webm just returns one channel labelled `[0, 1]` and adds
    // server-side processing for no payoff.
    if (channels >= 2) {
      merged.multichannel = true
      merged.channels = channels
    }

    const keepaliveIntervalMs =
      config.reconnect?.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS

    const client = new DeepgramClient({
      apiKey: config.apiKey,
      baseUrl: deriveBaseUrl(config.providerUrl),
    })

    // Defensive default: the SDK's ConnectArgs type marks `model` as
    // required, and DEFAULT_OPTIONS supplies one, but if a caller's
    // `options` explicitly cleared it we'd otherwise hand the SDK a
    // bad request. nova-3 mirrors DEFAULT_OPTIONS.
    if (merged.model == null) merged.model = 'nova-3'

    // The SDK's connect args type is broad and intersects our verbatim
    // option passthrough; cast through `unknown` keeps TS happy without
    // re-declaring every Deepgram option locally.
    const connectArgs = {
      ...merged,
      Authorization: `Token ${config.apiKey}`,
      // Disable the SDK's built-in reconnect: the session layer owns the
      // reconnect lifecycle so it can rebuild the MediaRecorder alongside
      // the socket and avoid the headerless-opus footgun.
      reconnectAttempts: 0,
      connectionTimeoutInSeconds: CONNECT_TIMEOUT_MS / 1000,
    } as unknown as Parameters<typeof client.listen.v1.connect>[0]

    // The SDK's `client.listen.v1.connect()` builds a V1Socket whose
    // underlying ReconnectingWebSocket is created with `startClosed: true`
    // — it doesn't actually open the WebSocket until we call
    // `live.connect()` below. Attach our handlers first so we don't miss
    // the `open` event, then trigger the real connection.
    const live = await client.listen.v1.connect(connectArgs)

    return new Promise<ProviderConnection>((resolve, reject) => {
      let open = false
      let closed = false
      let resolved = false
      let lastMessageAt = 0
      let keepaliveTimer: ReturnType<typeof setInterval> | null = null
      let connectTimer: ReturnType<typeof setTimeout> | null = null

      const stopKeepalive = (): void => {
        if (keepaliveTimer !== null) {
          clearInterval(keepaliveTimer)
          keepaliveTimer = null
        }
      }

      const safeKeepAlive = (): void => {
        try {
          live.sendKeepAlive({ type: 'KeepAlive' })
        } catch {
          // Socket might have raced into a non-OPEN state; the next health
          // check / explicit close will handle it.
        }
      }

      const connection: ProviderConnection = {
        send(buffer) {
          if (!open || closed) return
          try {
            live.sendMedia(buffer)
          } catch {
            // Socket dropped between our `open` check and the actual send.
            // Don't throw — `onClose` will fire and the session layer will
            // own the recovery.
          }
        },
        close() {
          if (closed) return
          closed = true

          if (connectTimer !== null) {
            clearTimeout(connectTimer)
            connectTimer = null
          }
          stopKeepalive()

          if (open) {
            try {
              live.sendCloseStream({ type: 'CloseStream' })
            } catch {
              // Already dying — fall through to the hard close.
            }
            // Give Deepgram a beat to flush remaining `is_final` results
            // before we yank the socket. This mirrors the previous
            // hand-rolled provider's flush window.
            setTimeout(() => {
              try {
                live.close()
              } catch {
                // ignore
              }
            }, CLOSE_FLUSH_MS)
          } else {
            try {
              live.close()
            } catch {
              // ignore
            }
          }
        },
        get isOpen() {
          return open && !closed
        },
        get lastMessageAt() {
          return lastMessageAt
        },
        ping() {
          if (!open || closed) return
          safeKeepAlive()
        },
      }

      connectTimer = setTimeout(() => {
        if (resolved) return
        resolved = true
        closed = true
        try {
          live.close()
        } catch {
          // ignore
        }
        reject(new Error('Deepgram WebSocket connection timed out'))
      }, CONNECT_TIMEOUT_MS)

      live.on('open', () => {
        if (connectTimer !== null) {
          clearTimeout(connectTimer)
          connectTimer = null
        }
        open = true
        lastMessageAt = Date.now()

        if (keepaliveIntervalMs > 0) {
          keepaliveTimer = setInterval(safeKeepAlive, keepaliveIntervalMs)
        }

        if (!resolved) {
          resolved = true
          resolve(connection)
        }
      })

      live.on('message', (msg) => {
        lastMessageAt = Date.now()
        // The SDK exposes a union of Results / Metadata / UtteranceEnd /
        // SpeechStarted; only Results carries a transcript. Narrow with a
        // local guard rather than re-stating the whole union here.
        const m = msg as {
          type?: string
          is_final?: boolean
          channel_index?: number[]
          channel?: {
            alternatives?: Array<{
              transcript?: string
              words?: Array<{ speaker?: number }>
            }>
          }
        }
        if (m.type !== 'Results') {
          // Metadata, UtteranceEnd, SpeechStarted etc. all count as
          // liveness signals but don't carry transcripts.
          return
        }
        const alt = m.channel?.alternatives?.[0]
        const text = alt?.transcript
        if (text == null) return
        // Deepgram reports channel as `[index, total]`; we only need the
        // index. Falls back to undefined for mono streams where the
        // session layer infers source from the configured singleton.
        const channelIndex = m.channel_index?.[0]
        onTranscript({
          text,
          isFinal: Boolean(m.is_final),
          speaker: alt?.words?.[0]?.speaker,
          channel: channelIndex,
        })
      })

      live.on('error', (err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err))
        if (!resolved) {
          resolved = true
          if (connectTimer !== null) {
            clearTimeout(connectTimer)
            connectTimer = null
          }
          closed = true
          stopKeepalive()
          reject(error)
          return
        }
        onError(error)
      })

      live.on('close', () => {
        stopKeepalive()
        if (!resolved) {
          // Closed before we ever opened — surface as a connect failure.
          resolved = true
          if (connectTimer !== null) {
            clearTimeout(connectTimer)
            connectTimer = null
          }
          closed = true
          reject(new Error('Deepgram WebSocket closed before opening'))
          return
        }
        if (closed) {
          // Intentional teardown via `connection.close()` — already
          // signalled callers, don't bubble a second event.
          return
        }
        closed = true
        open = false
        onClose()
      })

      // Now that handlers are attached, kick off the actual WebSocket
      // handshake. This call swaps the underlying ReconnectingWebSocket
      // out of its initial `startClosed: true` state and is what makes the
      // request show up in the browser network tab.
      try {
        live.connect()
      } catch (err) {
        if (!resolved) {
          resolved = true
          if (connectTimer !== null) {
            clearTimeout(connectTimer)
            connectTimer = null
          }
          closed = true
          stopKeepalive()
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      }
    })
  },
}
