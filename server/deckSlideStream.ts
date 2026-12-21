// Live build, server side (design-slides §4.5): turns the growing raw text of ONE slide call
// into append-only `deck_slide_delta` chunks.
//
//  - The text is cleaned like the finished slide (stray fences dropped, everything before the
//    first <section> dropped, nothing after </section>).
//  - It is cut at a boundary the browser can paint: never inside a half tag, a half entity or
//    an unclosed <style> (a stylesheet applies when it closes).
//  - The cut text goes through the SAME sanitizer as the finished slide (sanitizeDeckSlideHtml),
//    so a partial frame never carries anything the final slide would lose: scripts, handlers,
//    remote images, javascript: URLs. The client renders what it is sent, nothing more.
//  - The sanitizer closes open tags itself; a marker at the cut tells where the real text ends,
//    so the chunk never includes those synthetic closers and the next chunk can extend it.
//  - Rate limited: at most one delta per `minIntervalMs` (default 100 ms = 10 events/s per slide), on EVERY
//    path. The first delta goes out as soon as there is something to paint (the first token with a real
//    model); later pushes inside the interval only mark the text pending. flush() merges whatever is pending
//    into ONE delta and waits out the rest of the interval before sending it (it never bursts), so the
//    caller awaits it before the finished deck_slide (a slide finishes at most one interval later).
//  - Append-only keeps turn_events at about the final HTML size. In the rare case the sanitizer's
//    output for a longer input is not an extension of what was sent, one `reset` delta replaces
//    the client's copy.
import { sanitizeDeckSlideHtml } from './domains/branding/sanitizeDsHtml.ts'

export interface SlideDelta {
  chunk: string
  reset?: boolean
}
export interface SlideStreamerOptions {
  onDelta: (d: SlideDelta) => void
  now?: () => number
  minIntervalMs?: number
  /** Past this many characters of slide the stream stops; the finished slide corrects the view. */
  maxChars?: number
  /** Test seam; defaults to the finished slide's sanitizer in its partial (no memo, no egress log) mode. */
  sanitize?: (html: string) => string
  /** Test seam: waits `ms` (the clock the streamer reads through `now` is the caller's to advance). */
  sleep?: (ms: number) => Promise<void>
}

export const SLIDE_DELTA_MIN_INTERVAL_MS = 100
const MAX_STREAM_CHARS = 60_000
// a marker that survives the sanitizer unchanged and does not occur in this slide's text (re-rolled on a collision)
function cutMarker(text: string): string {
  let m = '~prism-cut-7f3a~'
  while (text.includes(m)) m = `~prism-cut-${Math.random().toString(36).slice(2, 8)}~`
  return m
}

/** The slide text so far, cleaned and cut at a paintable boundary ('' while there is nothing to paint). */
export function paintablePrefix(raw: string): string {
  let s = String(raw || '').replace(/```[a-z]*\n?/gi, '')
  s = s.replace(/`{1,2}$/, '') // a fence still being written
  const open = s.search(/<section\b/i)
  if (open < 0) return ''
  s = s.slice(open)
  const close = s.toLowerCase().lastIndexOf('</section>')
  if (close >= 0) return s.slice(0, close + '</section>'.length)
  const lt = s.lastIndexOf('<')
  if (lt >= 0 && s.indexOf('>', lt) < 0) s = s.slice(0, lt) // a half tag
  const style = s.search(/<style\b[^>]*>(?![\s\S]*<\/style)/i)
  if (style >= 0) s = s.slice(0, style) // an unclosed stylesheet
  return s.replace(/&#?[a-z0-9]{0,10}$/i, '') // a half entity
}

export function createSlideStreamer({ onDelta, now = Date.now, minIntervalMs = SLIDE_DELTA_MIN_INTERVAL_MS, maxChars = MAX_STREAM_CHARS, sanitize = (h) => sanitizeDeckSlideHtml(h, { partial: true }), sleep = (ms) => new Promise<void>((r) => setTimeout(r, ms)) }: SlideStreamerOptions) {
  let raw = ''
  let sent = ''
  let lastEmit = -Infinity // the first delta is never delayed
  let pending = false
  let stopped = false

  function emit() {
    pending = false
    const cut = paintablePrefix(raw)
    if (!cut) return
    if (cut.length > maxChars) {
      stopped = true
      return
    }
    const mark = cutMarker(cut)
    const out = sanitize(cut + mark)
    const at = out.indexOf(mark)
    if (at < 0) return
    const clean = out.slice(0, at)
    if (clean === sent) return
    lastEmit = now() // only an event that goes out takes the slot
    if (clean.startsWith(sent)) onDelta({ chunk: clean.slice(sent.length) })
    else onDelta({ chunk: clean, reset: true })
    sent = clean
  }

  return {
    /** `text` is the whole slide text so far (not a fragment). */
    push(text: string) {
      if (stopped) return
      raw = text
      pending = true
      if (now() - lastEmit >= minIntervalMs) emit()
    },
    /** Sends what is still held back as ONE delta, no earlier than the interval allows. */
    async flush() {
      if (stopped || !pending) return
      const wait = minIntervalMs - (now() - lastEmit)
      if (wait > 0) await sleep(wait)
      if (stopped || !pending) return
      emit()
    },
  }
}
