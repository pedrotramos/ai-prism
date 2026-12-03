// The title a new chat gets as soon as its first message is written (item 25), so the
// sidebar entry exists before the first token. generateAiTitle() replaces it when the
// answer is done; if that fails, this one stays (it is the persisted row's title).

export const PROVISIONAL_TITLE_MAX = 40
const DEFAULT_TITLE = 'Nova conversa'

// Leading markup that carries no meaning in a one-line title: heading #, blockquote >, list bullets / numbers,
// code fences, and bold/italic markers. URLs (no leading marker) and RTL text are left alone.
const LEADING_MARKUP = /^(?:\s*(?:#{1,6}\s+|>+\s*|[-*+•]\s+|\d{1,3}[.)]\s+|`{3,}\w*\s*|~{3,}\w*\s*))+/u

function stripMarkdown(text: string): string {
  return text
    .replace(LEADING_MARKUP, '')
    .replace(/(\*\*|__)(.+?)\1/gu, '$2')
    .replace(/^[*_`]+(?=\S)|(?<=\S)[*_`]+$/gu, '')
    .trim()
}

/** First ~N chars of the prompt (attachment names when it has no text), cut at a word boundary with an ellipsis. */
export function provisionalTitle(prompt?: string | null, attachNames?: string[] | null): string {
  const collapse = (s: string) => s.replace(/\s+/g, ' ').trim()
  // markup is stripped per line first: a fence or heading on its own line must not eat the real first line
  const lines = String(prompt || '').split(/\r?\n/).map((l) => stripMarkdown(l)).filter(Boolean)
  const text = collapse(lines.join(' ')) || collapse((attachNames || []).join(', '))
  if (!text) return DEFAULT_TITLE
  // code points, never UTF-16 units: a cut must not split a surrogate pair (emoji)
  const cps = Array.from(text)
  if (cps.length <= PROVISIONAL_TITLE_MAX) return text
  const cut = cps.slice(0, PROVISIONAL_TITLE_MAX + 1)
  const space = cut.lastIndexOf(' ')
  const head = (space > PROVISIONAL_TITLE_MAX / 2 ? cut.slice(0, space) : cps.slice(0, PROVISIONAL_TITLE_MAX)).join('')
  return head.replace(/[\s,.;:!?\-–—]+$/u, '') + '…'
}
