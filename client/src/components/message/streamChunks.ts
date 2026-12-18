// smooth-stream: a streaming markdown text cut into FINISHED blocks and a live tail.
//
// The chat re-parses the whole segment on every frame it grows, so a long answer costs O(n²) (measured: 29 s of CPU in a 45 s stream of 47k chars,
// frames over 33 ms in its second half). A block that is finished never changes again, so it is parsed once (the caller memoises each frozen piece
// by its text) and only the tail is parsed per frame. The cut is conservative: it only happens where the next block cannot be a continuation of
// the previous one, so each piece renders exactly as it would inside the whole text.

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
// a text with these has constructs that reach across blocks (a definition below changes a link above): one piece
const CROSS_BLOCK = /^ {0,3}\[[^\]\n]+\]:\s*\S|\[\^[^\]\n]+\]/m

/** The pieces add up to `text` exactly: frozen.join('') + tail === text. Each frozen piece ends with its blank line(s). */
export function splitStableMarkdown(text: string): { frozen: string[]; tail: string } {
  if (text.length < 2 || !text.includes('\n\n') || CROSS_BLOCK.test(text)) return { frozen: [], tail: text }
  const frozen: string[] = []
  let start = 0 // where the current piece begins
  let pos = 0
  let fence: { ch: string; len: number } | null = null
  let blankFrom = -1 // the offset where the current run of blank lines began (-1: not in one)
  let hasContent = false // the current piece holds a non-blank line (a piece of blank lines alone is never cut off)
  while (pos < text.length) {
    let eol = text.indexOf('\n', pos)
    const complete = eol !== -1
    if (!complete) eol = text.length
    const line = text.slice(pos, eol)
    const next = complete ? eol + 1 : text.length
    if (fence) {
      const m = FENCE.exec(line)
      if (complete && m && m[1]![0] === fence.ch && m[1]!.length >= fence.len && !m[2]!.trim()) fence = null
      blankFrom = -1
    } else if (!line.trim()) {
      if (complete && blankFrom === -1) blankFrom = pos
    } else {
      if (blankFrom !== -1 && hasContent && continuesNothing(line)) {
        frozen.push(text.slice(start, pos))
        start = pos
      }
      hasContent = true
      blankFrom = -1
      const m = FENCE.exec(line)
      if (m) fence = { ch: m[1]![0]!, len: m[1]!.length }
    }
    pos = next
  }
  return { frozen, tail: text.slice(start) }
}

/** Can this first line of a block, after a blank line, only begin a NEW block (never continue a list, a quote, a table or an indented block)? */
function continuesNothing(line: string): boolean {
  const c = line[0]!
  if (c === ' ' || c === '\t') return false // an indented continuation or code block
  if (c === '-' || c === '*' || c === '+' || c === '>' || c === '|') return false // a list item, a quote, a table (or a rule: kept whole, harmless)
  if (c >= '0' && c <= '9') return !/^\d+(?:[.)]|$)/.test(line) // "1." / "1)" is an ordered item, a bare "1" may become one
  return true
}
