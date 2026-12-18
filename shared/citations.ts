// Citation marks shared by the browser and the server (pure, no I/O).
//
// The model writes compact markers; the server resolves them against the per-turn source registry and persists the
// canonical form. One grammar, one scanner:
//
//   written by the model      persisted (server only)
//   [[S1]] [[S1, S3]]         {{cite:1,3}}        display numbers
//   [[?u1|0,2 p.p.]]          {{unc:u1|0,2 p.p.}} value text of a provisional value
//
// Fenced code and code spans are never scanned (same boundaries as client safeMessageMarkdown), so code is never
// rewritten. Only well-formed markers are tokens; malformed ones are reported by scanBadUncMarks so the server can
// reduce them to their value text.

export type MarkToken =
  | { kind: 'cite'; ids: string[]; start: number; end: number }
  | { kind: 'unc'; id: string; value: string; start: number; end: number }

export type BadUncMark = { value: string; start: number; end: number }

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const PARAGRAPH_BREAK = /\n[ \t]*\n/g

export const UNC_VALUE_MAX = 40
// `]` and `|` delimit the marker; the rest would be read as markdown inside a sentence.
const UNC_VALUE_BAD = /[\][|`*_~<>\\\n\r]/

// a marker directly after another `[` is a nested `[[[[S1]]]]`: malformed as a whole, never read as its inner marker
const CITE_RE = /(?<!\[)\[\[[ \t]*[Ss]\d+(?:[ \t]*,[ \t]*[Ss]\d+)*[ \t]*\]\]/g
const UNC_RE = /(?<!\[)\[\[\?(u\d{1,2})\|([^\]|\n`*_~<>\\]{1,40})\]\]/g
const CANON_CITE_RE = /\{\{cite:(\d+(?:,\d+)*)\}\}/g
const CANON_UNC_RE = /\{\{unc:(u\d{1,2})\|([^}|\n]{1,40})\}\}/g
// anything shaped like [[?id|…]] on one line, to catch the values UNC_RE refuses
const ANY_UNC_RE = /\[\[\?[^\]|\n]{0,8}\|([^\n]*?)\]\]/g

function escapedAt(s: string, at: number): boolean {
  let n = 0
  for (let i = at - 1; i >= 0 && s[i] === '\\'; i--) n++
  return n % 2 === 1
}

// Code spans of one paragraph: a run of N backticks closed by the next run of exactly N (CommonMark).
function spansIn(text: string, from: number, to: number, out: Array<[number, number]>): void {
  const s = text.slice(from, to)
  let i = 0
  while (i < s.length) {
    if (s[i] === '`' && !escapedAt(s, i)) {
      let j = i
      while (s[j] === '`') j++
      const n = j - i
      let close = -1
      for (let k = s.indexOf('`', j); k !== -1; ) {
        let e = k
        while (s[e] === '`') e++
        if (e - k === n) {
          close = k
          break
        }
        k = s.indexOf('`', e)
      }
      if (close !== -1) {
        out.push([from + i, from + close + n])
        i = close + n
        continue
      }
      i = j
      continue
    }
    i++
  }
}

/**
 * [start, end) ranges of fenced code (an unclosed fence runs to the end) and inline code spans, in the offsets of
 * `text`. CRLF and lone CR are read exactly like LF: the text is normalised to LF once, the LF scan runs on that, and
 * the ranges are mapped back to the original offsets.
 */
export function codeRanges(text: string): Array<[number, number]> {
  if (typeof text !== 'string' || !text) return []
  if (!text.includes('\r')) return codeRangesLF(text)
  let lf = ''
  const map: number[] = [] // normalised index -> original index
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === '\r') {
      map.push(i)
      lf += '\n'
      if (text[i + 1] === '\n') i++ // CRLF is one line break; its offset is the \r
    } else {
      map.push(i)
      lf += c
    }
  }
  map.push(text.length)
  return codeRangesLF(lf).map(([a, b]): [number, number] => [map[a]!, map[b]!])
}

function codeRangesLF(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let fence: string | null = null
  let fenceStart = 0
  let proseStart = -1
  const flushProse = (end: number) => {
    if (proseStart < 0) return
    const chunk = text.slice(proseStart, end)
    let last = 0
    PARAGRAPH_BREAK.lastIndex = 0
    for (let m = PARAGRAPH_BREAK.exec(chunk); m; m = PARAGRAPH_BREAK.exec(chunk)) {
      spansIn(text, proseStart + last, proseStart + m.index, ranges)
      last = m.index + m[0].length
    }
    spansIn(text, proseStart + last, end, ranges)
    proseStart = -1
  }
  let pos = 0
  while (pos <= text.length) {
    let eol = text.indexOf('\n', pos)
    if (eol === -1) eol = text.length
    const line = text.slice(pos, eol)
    if (fence) {
      const m = FENCE_CLOSE.exec(line)
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) {
        ranges.push([fenceStart, eol])
        fence = null
      }
    } else {
      const m = FENCE_OPEN.exec(line)
      if (m && !(m[1]![0] === '`' && line.slice(m[0].length).includes('`'))) {
        flushProse(pos > 0 ? pos - 1 : 0)
        fence = m[1]!
        fenceStart = pos
      } else if (proseStart < 0) proseStart = pos
    }
    pos = eol + 1
  }
  if (fence) ranges.push([fenceStart, text.length])
  else flushProse(text.length)
  return ranges.sort((a, b) => a[0] - b[0])
}

const inCode = (ranges: Array<[number, number]>, start: number, end: number): boolean =>
  ranges.some(([a, b]) => start < b && end > a)

const idsOf = (raw: string): string[] => raw.split(',').map((s) => s.trim().toUpperCase())

/** Well-formed markers, in text order, outside code. Never throws. */
export function scanMarks(text: string): MarkToken[] {
  if (typeof text !== 'string' || !text.includes('[[') && !text.includes('{{')) return []
  const code = codeRanges(text)
  const out: MarkToken[] = []
  const run = (re: RegExp, make: (m: RegExpExecArray) => MarkToken) => {
    re.lastIndex = 0
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const end = m.index + m[0].length
      if (!inCode(code, m.index, end)) out.push(make(m))
    }
  }
  run(CITE_RE, (m) => ({ kind: 'cite', ids: idsOf(m[0].slice(2, -2)), start: m.index, end: m.index + m[0].length }))
  run(UNC_RE, (m) => ({ kind: 'unc', id: m[1]!, value: m[2]!.trim(), start: m.index, end: m.index + m[0].length }))
  run(CANON_CITE_RE, (m) => ({ kind: 'cite', ids: m[1]!.split(','), start: m.index, end: m.index + m[0].length }))
  run(CANON_UNC_RE, (m) => ({ kind: 'unc', id: m[1]!, value: m[2]!, start: m.index, end: m.index + m[0].length }))
  return out.filter((t) => t.kind !== 'unc' || (t.value.length > 0 && t.value.length <= UNC_VALUE_MAX)).sort((a, b) => a.start - b.start)
}

/** `[[?id|…]]` markers whose value is empty, too long or has markdown punctuation, with the value as written. */
export function scanBadUncMarks(text: string): BadUncMark[] {
  if (typeof text !== 'string' || !text.includes('[[?')) return []
  const code = codeRanges(text)
  const good = new Set(scanMarks(text).map((t) => t.start))
  const out: BadUncMark[] = []
  ANY_UNC_RE.lastIndex = 0
  for (let m = ANY_UNC_RE.exec(text); m; m = ANY_UNC_RE.exec(text)) {
    const end = m.index + m[0].length
    if (good.has(m.index) || inCode(code, m.index, end)) continue
    if (!/^\[\[\?u\d{1,2}\|/.test(m[0])) continue
    out.push({ value: m[1]!, start: m.index, end })
  }
  return out
}

/** Value text of a malformed mark: trimmed, brackets and pipes removed. */
export const badMarkText = (value: string): string => value.replace(/[\][|]/g, '').trim()

/** Replay and copy: cites vanish, uncertainty marks keep their value text. Code is untouched. */
export function stripMarks(text: unknown): string {
  if (typeof text !== 'string') return ''
  const edits: Array<{ start: number; end: number; to: string }> = [
    ...scanMarks(text).map((t) => ({ start: t.start, end: t.end, to: t.kind === 'cite' ? '' : t.value })),
    ...scanBadUncMarks(text).map((t) => ({ start: t.start, end: t.end, to: badMarkText(t.value) })),
  ].sort((a, b) => a.start - b.start)
  let out = ''
  let at = 0
  for (const e of edits) {
    if (e.start < at) continue
    out += text.slice(at, e.start) + e.to
    at = e.end
  }
  return out + text.slice(at)
}
