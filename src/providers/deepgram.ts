/**
 * Deepgram Live API provider.
 *
 * Opens a WebSocket to Deepgram's streaming endpoint and forwards opus/webm
 * chunks directly (no PCM conversion). The SDK sets `encoding=opus` and a
 * couple of sensible defaults, but everything else in `transcription.options`
 * is passed through verbatim as query parameters.
 *
 * See: https://developers.deepgram.com/reference/speech-to-text-api/listen-streaming
 */

import type { DeepgramConfig, ProviderOptions } from '../types.js'
import type {
  Provider,
  ProviderConnection,
  ProviderConnectOptions,
} from './base.js'

const DEFAULT_URL = 'wss://api.deepgram.com/v1/listen'

const DEFAULT_OPTIONS: ProviderOptions = {
  model: 'nova-3',
  language: 'multi',
  smart_format: true,
  interim_results: true,
  endpointing: 300,
  encoding: 'opus',
}

/**
 * Serializes a flat object into URL query parameters. Arrays become repeated
 * keys (e.g. keywords=a&keywords=b), matching Deepgram's REST client behavior.
 */
function buildQueryString(options: ProviderOptions): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const v of value) params.append(key, String(v))
    } else {
      params.append(key, String(value))
    }
  }
  return params.toString()
}

function buildUrl(config: DeepgramConfig): string {
  const base = config.providerUrl ?? DEFAULT_URL
  const merged: ProviderOptions = { ...DEFAULT_OPTIONS, ...(config.options ?? {}) }
  // encoding is non-negotiable — the recorder produces webm/opus.
  merged.encoding = 'opus'
  const qs = buildQueryString(merged)
  return qs ? `${base}?${qs}` : base
}

export const deepgramProvider: Provider = {
  async connect(
    config,
    { onTranscript, onError, onClose }: ProviderConnectOptions,
  ): Promise<ProviderConnection> {
    if (config.provider !== 'deepgram') {
      throw new Error(
        `deepgramProvider received unexpected provider: ${(config as { provider: string }).provider}`,
      )
    }

    const url = buildUrl(config)

    return new Promise<ProviderConnection>((resolve, reject) => {
      let ws: WebSocket
      try {
        ws = new WebSocket(url, ['token', config.apiKey])
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }

      ws.binaryType = 'arraybuffer'

      let resolved = false
      let open = false

      ws.onopen = () => {
        open = true
        resolved = true
        resolve({
          send(buffer) {
            if (ws.readyState === WebSocket.OPEN) ws.send(buffer)
          },
          close() {
            if (ws.readyState === WebSocket.OPEN) {
              try {
                // Ask Deepgram to flush any buffered transcript before closing.
                ws.send(JSON.stringify({ type: 'CloseStream' }))
              } catch {
                // Ignore; we're closing anyway.
              }
              // Give Deepgram a moment to flush, then close.
              setTimeout(() => {
                if (ws.readyState <= WebSocket.OPEN) ws.close()
              }, 1500)
            } else if (ws.readyState === WebSocket.CONNECTING) {
              ws.close()
            }
          },
          get isOpen() {
            return open
          },
        })
      }

      ws.onerror = event => {
        const err = new Error('Deepgram WebSocket error')
        if (!resolved) {
          resolved = true
          reject(err)
        } else {
          onError(err)
        }
        // Silence unused var while keeping event available for future logging.
        void event
      }

      ws.onclose = () => {
        open = false
        onClose()
      }

      ws.onmessage = ({ data }) => {
        let msg: unknown
        try {
          msg = JSON.parse(typeof data === 'string' ? data : '')
        } catch {
          return
        }
        if (!msg || typeof msg !== 'object') return
        const channel = (msg as { channel?: { alternatives?: Array<{ transcript?: string }> } }).channel
        const text = channel?.alternatives?.[0]?.transcript
        if (text == null) return
        const isFinal = Boolean((msg as { is_final?: boolean }).is_final)
        onTranscript(text, isFinal)
      }
    })
  },
}
