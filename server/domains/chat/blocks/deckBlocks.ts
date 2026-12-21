import { sanitizeDeckSlideHtml } from '../../branding/sanitizeDsHtml.ts'
import { canonicalizeDeckCharts, capDeckSlide, MAX_MAP_EXTRA_DECK_CHARS } from '../../../deckCharts.ts'
import type { CapStats } from '../../../../shared/deckChartPlaceholders.ts'
import { type Json } from './types.ts'
import { scanJsonObject } from './jsonScan.ts'

// Pure-HTML deck engine (feat/deck-html-engine): a deck whose slides are
// self-contained flowing <section> HTML strings, not a semantic tree. Caps keep
// one block bounded; the light sanitizer only enforces shape + strips scripts
// (the iframe renders sandboxed; sanitizeDeckSlideHtml also strips every no-click egress path).
const MAX_HTML_DECK_SLIDES = 40
const MAX_HTML_SLIDE_CHARS = 60_000
export function sanitizeHtmlDeck(raw: Json, stats?: CapStats) {
  if (!raw || typeof raw.title !== 'string' || !raw.title.trim() || !Array.isArray(raw.slides)) return null
  let mapRoom = MAX_MAP_EXTRA_DECK_CHARS // what the deck's map figures may add beyond the per-slide cap, in all
  const slides = raw.slides
    .slice(0, MAX_HTML_DECK_SLIDES)
    .map((s: Json) => {
      let html = typeof s === 'string' ? s : typeof s?.html === 'string' ? s.html : ''
      if (!html.trim()) return null
      // ONE pass (design-c6-slide-cap.md): every chart figure is canonicalized (design-charts CH5) and the slide is held to the 60,000 chars of its own content plus the deck's
      // room for maps, in document order; a map past the room is its table, the cut never lands inside a figure and nothing after it is parsed.
      // Then neutralize: handlers, script URLs, meta/base/link/frames/forms, ping and every remote src/srcset/poster/url()/@import (md-exfil T5). A cut tag is closed by the parser.
      const capped = capDeckSlide(html, MAX_HTML_SLIDE_CHARS, mapRoom, stats)
      mapRoom -= capped.extra
      html = sanitizeDeckSlideHtml(capped.html)
      // the sanitizer re-serializes every attribute (double quotes, &quot;): the figure goes back to its canonical form, and a cap that cut a figure is a table or nothing
      html = canonicalizeDeckCharts(html, stats)
      return html.trim() ? html : null
    })
    .filter(Boolean)
  if (!slides.length) return null
  return {
    title: raw.title.trim().slice(0, 200),
    audience: typeof raw.audience === 'string' ? raw.audience.slice(0, 200) : undefined,
    author: typeof raw.author === 'string' ? raw.author.slice(0, 200) : undefined,
    slides,
  }
}

// FASE 1 do deck (opção 1 — por slide): a PLANTA que o modelo emite no turno de
// chat (bloco `deck-outline`). Não é markup — é o conteúdo editorial de cada
// slide, que o servidor materializa em HTML slide a slide (deckHtmlGenerate.js).
// Nunca vira um bloco visível ao usuário; é consumido e substituído por um
// `deck-html` no server. Caps espelham os do deck HTML (mesmo teto de slides);
// cada brief é capado para não estourar o prompt de materialização.
const MAX_OUTLINE_BRIEF_CHARS = 8_000
const OUTLINE_SLIDE_KINDS = new Set([
  'cover', 'divider', 'content', 'cards', 'kpi', 'comparison', 'timeline', 'chart', 'architecture', 'closing',
])
export function sanitizeDeckOutline(raw: Json) {
  if (!raw || typeof raw.title !== 'string' || !raw.title.trim() || !Array.isArray(raw.slides)) return null
  const str = (v: Json, cap: Json) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, cap) : undefined)
  let mapRoom = MAX_MAP_EXTRA_DECK_CHARS // what the deck's map figures may add beyond the per-slide cap, in all
  const slides = raw.slides
    .slice(0, MAX_HTML_DECK_SLIDES)
    .map((s: Json) => {
      if (!s || typeof s !== 'object') return null
      const brief = {
        kind: OUTLINE_SLIDE_KINDS.has(s.kind) ? s.kind : 'content',
        kicker: str(s.kicker, 120),
        headline: str(s.headline, 400),
        support: str(s.support, 400),
        content: str(s.content, MAX_OUTLINE_BRIEF_CHARS),
        footnote: str(s.footnote, 400),
        notes: str(s.notes, 2_000),
      }
      // a slide with nothing to say is dropped (never materialize an empty brief)
      if (!brief.headline && !brief.content && !brief.kicker) return null
      return brief
    })
    .filter(Boolean)
  if (!slides.length) return null
  return {
    title: raw.title.trim().slice(0, 200),
    audience: str(raw.audience, 200),
    author: str(raw.author, 200),
    slides,
  }
}

// Read one top-level string field ("title"/"audience"/"author") from the HEAD of
// a (possibly truncated) outline object — used when the full JSON.parse fails and
// we salvage. Honors JSON string escapes. Returns undefined if absent/unparseable.
function outlineStrField(head: Json, name: Json) {
  const m = new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(head)
  if (!m) return undefined
  try {
    return JSON.parse(`"${m[1]}"`)
  } catch {
    return undefined
  }
}

// Salvage as many COMPLETE slide-brief objects as possible from a truncated
// "slides":[ … array, starting just past the '['. Stops at the first incomplete
// (truncated) element, the closing ']', or anything unexpected — so a cut in the
// middle of slide N still yields slides 0..N-1. Never throws.
function salvageOutlineSlides(text: Json, arrayStart: Json) {
  const slides = []
  let i = arrayStart
  const n = text.length
  for (;;) {
    while (i < n && /[\s,]/.test(text[i])) i++
    if (i >= n || text[i] === ']') break
    if (text[i] !== '{') break
    const sc = scanJsonObject(text, i)
    if (!sc) break // last element is truncated — stop here
    try {
      slides.push(JSON.parse(sc.json))
    } catch {
      break
    }
    i = sc.end
  }
  return slides
}

// Finds the `deck-outline` plan in the model's answer and returns
// { outline, start, end, partial } — the sanitized plan plus the [start, end) span
// to replace with the materialized `deck-html` after Phase 2. Robust by design,
// because a reasoning-heavy model can burn its output budget on thinking and
// TRUNCATE the outline JSON mid-array (the reported "stuck at Building the
// slides…" bug): rather than return null on a truncated block — which would leave
// the Studio spinning forever — it SALVAGES every complete slide brief before the
// cut so the user still gets a (shorter) real deck. Also tolerates an outline that
// the model emitted without a ```prism-block fence. Returns null only when there's
// no recoverable outline at all. `partial:true` flags a salvaged/truncated plan.
export function extractDeckOutline(fullText: Json) {
  if (typeof fullText !== 'string' || !fullText.includes('deck-outline')) return null
  // locate the object that declares type:"deck-outline" (fenced or bare)
  const marker = /["']type["']\s*:\s*["']deck-outline["']/.exec(fullText)
  if (!marker) return null
  const objStart = fullText.lastIndexOf('{', marker.index)
  if (objStart < 0) return null
  // include a ```prism-block fence immediately preceding the object in the span,
  // so replacing [start,end) leaves no dangling fence/JSON behind
  let start = objStart
  const fenceBefore = /```(?:prism-block)?[ \t]*\r?\n?\s*$/.exec(fullText.slice(0, objStart))
  if (fenceBefore) start = fenceBefore.index

  // 1) happy path — a complete, balanced object
  const scanned = scanJsonObject(fullText, objStart)
  if (scanned) {
    try {
      const raw = JSON.parse(scanned.json)
      if (raw?.type === 'deck-outline') {
        const outline = sanitizeDeckOutline(raw)
        if (outline) {
          let end = scanned.end
          const fenceClose = /^[ \t]*\r?\n?```/.exec(fullText.slice(end))
          if (fenceClose) end += fenceClose[0].length
          return { outline, start, end, partial: false }
        }
      }
    } catch {
      /* fall through to salvage */
    }
  }

  // 2) truncated/malformed — salvage complete slide briefs before the cut
  const head = fullText.slice(objStart, objStart + 2000)
  const arr = /"slides"\s*:\s*\[/.exec(fullText.slice(objStart))
  if (!arr) return null
  const slides = salvageOutlineSlides(fullText, objStart + arr.index + arr[0].length)
  if (!slides.length) return null
  const outline = sanitizeDeckOutline({
    type: 'deck-outline',
    // title sits at the head of the object, so it's virtually always intact; the
    // fallback only guards the pathological cut-before-the-title case so a fully
    // salvageable set of slides isn't lost over a missing title.
    title: outlineStrField(head, 'title') || 'Apresentação',
    audience: outlineStrField(head, 'audience'),
    author: outlineStrField(head, 'author'),
    slides,
  })
  if (!outline) return null
  // a truncated block runs to EOF (the whole answer is the outline on a deck turn)
  return { outline, start, end: fullText.length, partial: true }
}


// AI edits must run against what the user is LOOKING AT, not the last-saved
// copy: the Studio does commit-based editing, so a deck can carry manual edits
// (moved elements, replaced images, undo/redo) that haven't been PATCHed yet.
// The client sends its in-memory `slides`; we validate them into the same shape
// getDeck returns (string | {html, notes}) and edit from those. Ownership,
// title and meta still come from the DB deck — the body only supplies content.
// Returns null (→ caller falls back to the persisted slides) when the payload
// is absent or unusable, so a malformed body can never wipe the deck.
export function clientWorkingSlides(rawSlides: Json, stats?: CapStats) {
  if (!Array.isArray(rawSlides) || !rawSlides.length) return null
  const out = []
  let mapRoom = MAX_MAP_EXTRA_DECK_CHARS
  for (const s of rawSlides.slice(0, MAX_HTML_DECK_SLIDES)) {
    const html = typeof s === 'string' ? s : typeof s?.html === 'string' ? s.html : null
    if (typeof html !== 'string' || !html.trim() || !/<section/i.test(html)) return null
    const cap = capDeckSlide(html, MAX_HTML_SLIDE_CHARS, mapRoom, stats)
    mapRoom -= cap.extra
    const capped = cap.html
    const notes = s && typeof s === 'object' && typeof s.notes === 'string' ? s.notes : undefined
    out.push(notes ? { html: capped, notes } : capped)
  }
  return out.length ? out : null
}

// Validate image attachments sent inline in a JSON body (the deck/spreadsheet
// tweak endpoints are plain JSON, not multipart). Each attachment carries two
// channels (see usePromptImages):
//   • dataUrl   — the ORIGINAL bytes (may be SVG). Used to INSERT the image as
//                 a real <img> asset into the slide (kept vector for SVG).
//   • visionUrl — a RASTER data URL the MODEL can see. The gateway vision API
//                 rejects SVG, so `vision` is always raster; if a caller sends
//                 only `dataUrl` and it's raster, that doubles as the vision URL.
// Returns [{ index, dataUrl, vision, isSvg }] (1-based index for `data-attach`).
// Caps count and per-image size so a body can't blow up the model request.
// Never throws. An attachment whose vision channel is SVG/absent is dropped from
// the vision list (a bad URL would 400 the whole model request), but its
// original may still be inserted.
export const MAX_TWEAK_IMAGES = 4
const MAX_TWEAK_IMAGE_CHARS = 9_000_000 // ~6.7MB decoded — matches the client cap
const IMG_DATA_URL_RE = /^data:image\/[a-z0-9.+-]+;base64,/i
const SVG_DATA_URL_RE = /^data:image\/svg\+xml/i
export function parseInlineImages(raw: Json) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const im of raw.slice(0, MAX_TWEAK_IMAGES)) {
    const original = typeof im === 'string' ? im : typeof im?.dataUrl === 'string' ? im.dataUrl : null
    if (!original || !IMG_DATA_URL_RE.test(original) || original.length > MAX_TWEAK_IMAGE_CHARS) continue
    // vision channel: explicit visionUrl, else the original when it's raster
    let vision = typeof im?.visionUrl === 'string' && IMG_DATA_URL_RE.test(im.visionUrl) ? im.visionUrl : original
    if (SVG_DATA_URL_RE.test(vision) || vision.length > MAX_TWEAK_IMAGE_CHARS) vision = null // vision API is raster-only
    out.push({ index: out.length + 1, dataUrl: original, vision, isSvg: SVG_DATA_URL_RE.test(original) })
  }
  return out
}

// Given the model's returned slide HTML and the attachments, splice each real
// attachment in wherever the model placed a `<img data-attach="N" ...>` marker
// (N is 1-based, matching parseInlineImages' `index`). The model decides IF and
// WHERE to insert and picks the styling; we only swap the marker's `src` for the
// real (possibly SVG, kept vector) data URL. Markers with no matching attachment
// are dropped so a stray one never renders a broken image. Returns the HTML with
// markers resolved. Pure string op — safe on any HTML.
export function spliceAttachedImages(html: Json, attachments: Json) {
  if (typeof html !== 'string' || !html || !attachments?.length) return html || ''
  const byIndex = new Map(attachments.map((a: Json) => [String(a.index), a.dataUrl]))
  return html.replace(/<img\b([^>]*?)\bdata-attach="(\d+)"([^>]*?)>/gi, (m, pre, n, post) => {
    const url = byIndex.get(String(n))
    if (!url) return '' // no such attachment — drop the marker
    const attrs = (pre + post).replace(/\bsrc="[^"]*"/i, '').replace(/\s+/g, ' ').trim()
    return `<img ${attrs} src="${url}">`
  })
}
