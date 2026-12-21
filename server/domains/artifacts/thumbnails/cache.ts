// The in-process LRU of composed thumbnails (design-charts §5.6): 300 entries or 32 MB, whichever fills first. It is consulted ONLY after the access query succeeded:
// the key never stands in for authorization (a cached picture of a deck a caller may no longer read must never be served).
import type { ThumbKind } from '../../../../shared/thumbnails.ts'

export const CACHE_MAX_ENTRIES = 300
export const CACHE_MAX_BYTES = 32 * 1024 * 1024

/**
 * `kind:id:(v<n>|r<rev>):t<template>`, with a `s<shareId>:` prefix for a `versions` share. That grant lists a fixed set of versions, so its entries live in their own scope:
 * a version warmed through the owner route (or another share) is never served to a share that does not list it.
 */
export function thumbnailKey(kind: ThumbKind, id: string, ref: { versionNo?: number; revision?: number }, templateKey: string, scope?: string): string {
  return `${scope ? `s${scope}:` : ''}${kind}:${id}:${ref.versionNo != null ? `v${ref.versionNo}` : `r${ref.revision ?? 0}`}:t${templateKey}`
}

export interface ThumbnailCache {
  get(key: string): string | undefined
  set(key: string, svg: string): void
  readonly size: number
  readonly bytes: number
  readonly maxEntries: number
  readonly maxBytes: number
}

export function createThumbnailCache({ maxEntries = CACHE_MAX_ENTRIES, maxBytes = CACHE_MAX_BYTES }: { maxEntries?: number; maxBytes?: number } = {}): ThumbnailCache {
  const map = new Map<string, { svg: string; bytes: number }>() // insertion order = recency (a read re-inserts)
  let bytes = 0
  const drop = (key: string) => {
    const e = map.get(key)
    if (!e) return
    bytes -= e.bytes
    map.delete(key)
  }
  return {
    get(key) {
      const e = map.get(key)
      if (!e) return undefined
      map.delete(key)
      map.set(key, e)
      return e.svg
    },
    set(key, svg) {
      const size = Buffer.byteLength(svg)
      drop(key)
      if (size > maxBytes) return
      map.set(key, { svg, bytes: size })
      bytes += size
      while (map.size > maxEntries || bytes > maxBytes) {
        const oldest = map.keys().next().value
        if (oldest === undefined) break
        drop(oldest)
      }
    },
    get size() { return map.size },
    get bytes() { return bytes },
    maxEntries,
    maxBytes,
  }
}

/** The process-wide cache the routes use. */
export const thumbnailCache: ThumbnailCache = createThumbnailCache()
