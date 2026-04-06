/**
 * Tiny typed event emitter. No deps, no Node dependency.
 */

type Handler<T> = (payload: T) => void

export class TypedEmitter<EventMap extends Record<string, unknown>> {
  private handlers: {
    [K in keyof EventMap]?: Set<Handler<EventMap[K]>>
  } = {}

  on<E extends keyof EventMap>(event: E, handler: Handler<EventMap[E]>): void {
    if (!this.handlers[event]) this.handlers[event] = new Set()
    this.handlers[event]!.add(handler)
  }

  off<E extends keyof EventMap>(event: E, handler: Handler<EventMap[E]>): void {
    this.handlers[event]?.delete(handler)
  }

  emit<E extends keyof EventMap>(event: E, payload: EventMap[E]): void {
    const set = this.handlers[event]
    if (!set) return
    for (const handler of set) {
      try {
        handler(payload)
      } catch (err) {
        // Swallow listener errors so one bad handler can't break the stream.
        // eslint-disable-next-line no-console
        console.error('[notetaker-sdk] event handler threw:', err)
      }
    }
  }

  removeAll(): void {
    this.handlers = {}
  }
}
