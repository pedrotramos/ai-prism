// One shared 1 s clock for every visible tool timer. A running tool call shows
// `now - startedAt`, computed here on the client, so the counter moves every
// second whether or not the server sent anything (its progress pings arrive
// about every 7 s). The interval exists only while something subscribes, and
// only the subscribed leaf re-renders: the message rows around it stay put.
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | null = null
let current = Date.now()

/** useSyncExternalStore subscribe: starts the shared interval with the first listener, clears it with the last. */
export function subscribe(cb: () => void): () => void {
  if (listeners.size === 0) {
    current = Date.now()
    timer = setInterval(() => {
      current = Date.now()
      for (const l of [...listeners]) l()
    }, 1000)
  }
  listeners.add(cb)
  return () => {
    if (!listeners.delete(cb)) return
    if (listeners.size === 0 && timer != null) {
      clearInterval(timer)
      timer = null
    }
  }
}

/** The time of the last tick (stable between ticks, as useSyncExternalStore requires). */
export function getSnapshot(): number {
  return current
}

export function subscriberCount(): number {
  return listeners.size
}
