// Tool results from Genie One / Genie Agents (and any tool answering in the
// same shape) are markdown laced with HTML: `<details><summary>` reasoning
// blocks and `<!-- ... -->` agent instructions. The markdown renderer never
// runs raw HTML, so left alone those tags print as text. parseToolResult turns
// the text into a small tree instead: collapsible sections (details/summary,
// nested) holding markdown. It is an allowlist: only details and summary
// survive, with their attributes dropped; comments, script/style (content
// included) and every other known HTML element are removed (their inner text
// stays); anything that is not an HTML element (`List<String>`) stays as text
// and is escaped by the markdown path as usual. Code is never touched.

export type ResultNode = { type: 'md'; text: string } | { type: 'details'; summary: string; children: ResultNode[] }

const HTML_ELEMENTS = new Set(
  (
    'a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite code col colgroup data datalist dd del dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp section select slot small source span strong sub sup svg table tbody td template textarea tfoot th thead time title tr track u ul var video wbr math'
  ).split(' ')
)

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const INLINE_CODE = /(`+)[\s\S]*?[^`]\1(?!`)/g
const TOKEN = /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>|<(\/?)([a-zA-Z][\w-]*)\b[^>]*>/gi

type Chunk = { code: boolean; text: string }

// Splits into fenced-code lines, inline code spans and prose, keeping every character.
function chunks(text: string): Chunk[] {
  const out: Chunk[] = []
  let prose: string[] = []
  let fence: string | null = null
  let code: string[] = []
  const flush = () => {
    if (!prose.length) return
    const s = prose.join('')
    prose = []
    let last = 0
    for (const m of s.matchAll(INLINE_CODE)) {
      if (m.index > last) out.push({ code: false, text: s.slice(last, m.index) })
      out.push({ code: true, text: m[0] })
      last = m.index + m[0].length
    }
    if (last < s.length) out.push({ code: false, text: s.slice(last) })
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

export function parseToolResult(text: unknown): ResultNode[] {
  if (typeof text !== 'string' || !text) return []
  const root: ResultNode[] = []
  const stack: { summary: string; children: ResultNode[] }[] = []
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
  const close = () => {
    flush()
    const d = stack.pop()
    if (d) target().push({ type: 'details', summary: d.summary, children: d.children })
  }

  for (const c of chunks(text)) {
    if (c.code) {
      add(c.text)
      continue
    }
    let last = 0
    for (const m of c.text.matchAll(TOKEN)) {
      add(c.text.slice(last, m.index))
      last = m.index + m[0].length
      if (m[1] || m[0].startsWith('<!--')) continue // comment / script / style: dropped whole
      const closing = m[2] === '/'
      const name = m[3]!.toLowerCase()
      if (name === 'details') {
        if (!closing) {
          flush()
          stack.push({ summary: '', children: [] })
        } else if (stack.length) close()
      } else if (name === 'summary') {
        if (!closing) {
          if (stack.length && summary === null) summary = ''
        } else if (summary !== null) {
          stack[stack.length - 1]!.summary = summary.replace(/\s+/g, ' ').trim()
          summary = null
        }
      } else if (!HTML_ELEMENTS.has(name)) {
        add(m[0]) // not HTML (generic type, placeholder): plain text
      }
    }
    add(c.text.slice(last))
  }
  if (summary !== null && stack.length) stack[stack.length - 1]!.summary = summary.replace(/\s+/g, ' ').trim()
  summary = null
  while (stack.length) close()
  flush()
  return root
}
