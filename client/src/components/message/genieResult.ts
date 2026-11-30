// Tool results from Genie One / Genie Agents (and any tool answering in the
// same shape) are markdown laced with HTML: `<details><summary>` reasoning
// blocks and `<!-- ... -->` agent instructions. The markdown renderer never
// runs raw HTML, so left alone those tags print as text. parseToolResult turns
// the text into a small tree instead: collapsible sections (details/summary,
// nested) holding markdown. It is an allowlist: only details and summary
// survive, with their attributes dropped; comments, script/style (content
// included) and every other known HTML element are removed (their inner text
// stays); custom elements and tags carrying attributes are removed the same
// way, so no attribute is ever shown. A bare `<Word>` that is not an HTML
// element (`List<String>`) stays as text and is escaped by the markdown path
// as usual. Code is never touched. The scan is linear: every search is bounded
// by a cached "nothing further" answer, and nesting depth is capped.

export type ResultNode = { type: 'md'; text: string } | { type: 'details'; summary: string; children: ResultNode[] }

const HTML_ELEMENTS = new Set(
  (
    'a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite code col colgroup data datalist dd del dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp section select slot small source span strong sub sup svg table tbody td template textarea tfoot th thead time title tr track u ul var video wbr math'
  ).split(' ')
)

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const TAG_NAME = /<(\/?)([a-zA-Z][\w-]*)/y
// anything after the tag name (boolean or valued attributes, a self-closing slash): not a bare `<Word>`
const ATTR = /^(\s+\S|\/)/
const MAX_DEPTH = 8

/** Optional instrumentation: `scanned` counts the characters the searches walked. */
export interface ParseStats {
  scanned: number
}

type Chunk = { code: boolean; text: string }

// Inline code spans in one prose string: a run of N backticks closed by the next
// run of exactly N. Runs are indexed once, so finding a closer is a pointer move.
function inlineCode(s: string, out: Chunk[], stats?: ParseStats) {
  if (stats) stats.scanned += s.length
  const runs: { start: number; end: number }[] = []
  for (let i = 0; i < s.length; ) {
    if (s[i] !== '`') {
      i++
      continue
    }
    let j = i
    while (s[j] === '`') j++
    runs.push({ start: i, end: j })
    i = j
  }
  const byLen = new Map<number, number[]>()
  runs.forEach((r, k) => {
    const n = r.end - r.start
    const l = byLen.get(n)
    if (l) l.push(k)
    else byLen.set(n, [k])
  })
  const ptr = new Map<number, number>()
  let last = 0
  for (let k = 0; k < runs.length; k++) {
    const r = runs[k]!
    if (r.start < last) continue
    const n = r.end - r.start
    const list = byLen.get(n)!
    let p = ptr.get(n) ?? 0
    while (p < list.length && list[p]! <= k) p++
    ptr.set(n, p)
    if (p >= list.length) continue
    const close = runs[list[p]!]!
    if (r.start > last) out.push({ code: false, text: s.slice(last, r.start) })
    out.push({ code: true, text: s.slice(r.start, close.end) })
    last = close.end
  }
  if (last < s.length) out.push({ code: false, text: s.slice(last) })
}

// Splits into fenced-code lines, inline code spans and prose, keeping every character.
function chunks(text: string, stats?: ParseStats): Chunk[] {
  const out: Chunk[] = []
  let prose: string[] = []
  let fence: string | null = null
  let code: string[] = []
  const flush = () => {
    if (!prose.length) return
    const s = prose.join('')
    prose = []
    inlineCode(s, out, stats)
  }
  const lines = text.split('\n')
  lines.forEach((line, i) => {
    const nl = i < lines.length - 1 ? '\n' : ''
    if (fence) {
      code.push(line + nl)
      const m = FENCE_CLOSE.exec(line)
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) {
        out.push({ code: true, text: code.join('') })
        code = []
        fence = null
      }
      return
    }
    const m = FENCE_OPEN.exec(line)
    if (m && !(m[1]![0] === '`' && line.slice(m[0].length).includes('`'))) {
      flush()
      fence = m[1]!
      code = [line + nl]
      return
    }
    prose.push(line + nl)
  })
  flush()
  if (code.length) out.push({ code: true, text: code.join('') })
  return out
}

export function parseToolResult(text: unknown, stats?: ParseStats): ResultNode[] {
  if (typeof text !== 'string' || !text) return []
  const root: ResultNode[] = []
  const stack: { summary: string; children: ResultNode[] }[] = []
  let overflow = 0 // <details> beyond MAX_DEPTH: ignored, and so are their closers
  let buf = ''
  let summary: string | null = null // collecting a <summary> when non-null
  const target = () => (stack.length ? stack[stack.length - 1]!.children : root)
  const flush = () => {
    const t = buf.trim()
    buf = ''
    if (t) target().push({ type: 'md', text: t })
  }
  const add = (s: string) => {
    if (summary !== null) summary += s
    else buf += s
  }
  const endSummary = () => {
    if (summary !== null && stack.length) stack[stack.length - 1]!.summary = summary.replace(/\s+/g, ' ').trim()
    summary = null
  }
  const close = () => {
    flush()
    const d = stack.pop()
    if (d) target().push({ type: 'details', summary: d.summary, children: d.children })
  }

  for (const c of chunks(text, stats)) {
    if (c.code) {
      add(c.text)
      continue
    }
    const s = c.text
    const lower = s.toLowerCase()
    // each search remembers "nothing further": a later start cannot succeed either
    const none = new Set<string>()
    const find = (needle: string, from: number, hay = s): number => {
      if (none.has(needle)) return -1
      const at = hay.indexOf(needle, from)
      if (stats) stats.scanned += (at === -1 ? hay.length : at) - from
      if (at === -1) none.add(needle)
      return at
    }
    let gt = -2 // cached position of the next '>' (>= current start), -1 when none
    let i = 0
    let last = 0
    while (i < s.length) {
      const lt = s.indexOf('<', i)
      if (stats) stats.scanned += (lt === -1 ? s.length : lt) - i
      if (lt === -1) break
      i = lt + 1
      let end = -1 // end (exclusive) of the markup starting at lt
      let kind: 'drop' | 'tag' | null = null
      let tag: RegExpExecArray | null = null
      if (s.startsWith('<!--', lt)) {
        const e = find('-->', lt + 4)
        if (e !== -1) {
          end = e + 3
          kind = 'drop'
        }
      } else if (/^<(script|style)\b/i.test(s.slice(lt, lt + 9))) {
        const name = lower.startsWith('<script', lt) ? 'script' : 'style'
        const e = find('</' + name, lt + 1, lower)
        const g = e === -1 ? -1 : find('>', e)
        // an unclosed script/style swallows the rest, as a browser would
        end = g === -1 ? s.length : g + 1
        kind = 'drop'
      } else {
        TAG_NAME.lastIndex = lt
        tag = TAG_NAME.exec(s)
        if (tag) {
          if (gt !== -1 && gt < lt) {
            gt = s.indexOf('>', lt)
            if (stats) stats.scanned += (gt === -1 ? s.length : gt) - lt
          }
          if (gt !== -1) {
            end = gt + 1
            kind = 'tag'
          }
        }
      }
      if (!kind) continue // a lone '<' is text
      add(s.slice(last, lt))
      last = i = end
      if (kind === 'drop') continue
      const closing = tag![1] === '/'
      const name = tag![2]!.toLowerCase()
      const attrs = s.slice(lt + tag![0].length, end - 1)
      if (name === 'details') {
        endSummary()
        if (!closing) {
          if (stack.length >= MAX_DEPTH) overflow++
          else {
            flush()
            stack.push({ summary: '', children: [] })
          }
        } else if (overflow) overflow--
        else if (stack.length) close()
      } else if (name === 'summary') {
        if (!closing) {
          if (stack.length && summary === null && !overflow) summary = ''
        } else endSummary()
      } else if (!closing && !HTML_ELEMENTS.has(name) && !name.includes('-') && !ATTR.test(attrs)) {
        add(s.slice(lt, end)) // a bare non-HTML word (generic type, placeholder): plain text
      }
    }
    add(s.slice(last))
  }
  endSummary()
  while (stack.length) close()
  flush()
  return root
}
