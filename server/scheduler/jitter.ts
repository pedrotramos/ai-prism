// Deterministic jitter of a schedule's slot (v2-scope runner-t4, design §3: 0-90 s per schedule).
//
// Every schedule at "09:00" would otherwise fire in the same second. The offset is a hash of the schedule's id, so it never changes (the next run shown to the
// user is stable) and it needs no state. The stored next_run_at is the occurrence plus this offset; the slot of a run is that stored time.
export const JITTER_WINDOW_MS = 90_000

/** 0 <= result < 90 000 ms, the same for the same id on every replica (FNV-1a over the id's digits). */
export function scheduleJitterMs(id: string | number): number {
  let h = 0x811c9dc5
  for (const ch of String(id)) {
    h ^= ch.charCodeAt(0)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  // one more avalanche step: ids are small consecutive integers and FNV alone clusters them
  h = (h ^ (h >>> 15)) >>> 0
  h = Math.imul(h, 0x2c1b3c6d) >>> 0
  h = (h ^ (h >>> 12)) >>> 0
  return h % JITTER_WINDOW_MS
}
