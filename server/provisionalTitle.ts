// The title a new chat gets as soon as its first message is written (item 25), so the
// sidebar entry exists before the first token. generateTitle() replaces it when the
// answer is done; if that fails, this one stays (it is the persisted row's title).

export const PROVISIONAL_TITLE_MAX = 40
const DEFAULT_TITLE = 'Nova conversa'

/** First ~N chars of the prompt (attachment names when it has no text), cut at a word boundary with an ellipsis. */
export function provisionalTitle(prompt?: string | null, attachNames?: string[] | null): string {
  const text = String(prompt || '').replace(/\s+/g, ' ').trim() || (attachNames || []).join(', ').replace(/\s+/g, ' ').trim()
  if (!text) return DEFAULT_TITLE
  if (text.length <= PROVISIONAL_TITLE_MAX) return text
  const cut = text.slice(0, PROVISIONAL_TITLE_MAX + 1)
  // the char right after the limit being a space means the cut is already on a word end
  const space = cut.lastIndexOf(' ')
  const head = space > PROVISIONAL_TITLE_MAX / 2 ? cut.slice(0, space) : text.slice(0, PROVISIONAL_TITLE_MAX)
  return head.replace(/[\s,.;:!?\-–—]+$/u, '') + '…'
}
