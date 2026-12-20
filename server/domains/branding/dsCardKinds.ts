// Import-time slide kinds of a design system's cards (design-slides §4.6). The importer (the browser) sends the cards; before they are stored, every Slides/Templates card
// without a kind gets one from ONE cheap labeling call (llm.labelDsCardKinds) and the kind is written into the card JSON (no DDL: ds_cards is jsonb). Best-effort: a
// gateway failure or a slow answer leaves the cards unlabeled, and matching falls back to the card titles (pickSpecimens).
import { labelDsCardKinds } from '../../llm.ts'
import { isSlideKind } from '../../deckHtmlPolicy.ts'

type Card = { id?: unknown; group?: unknown; title?: unknown; description?: unknown; html?: unknown; kind?: unknown; [k: string]: unknown }

const SLIDE_GROUP = /slide|template|modelo|plantilla/
export const LABEL_TIMEOUT_MS = 12_000

const fold = (s: unknown): string => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

// the first words a viewer would read on the slide: tags, styles and scripts gone, entities not decoded (the model only needs the gist)
function visibleText(html: unknown): string {
  return String(html || '')
    .replace(/<(style|script|svg)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

/**
 * The cards with a `kind` on every Slides/Templates card the model could classify. Pure on its input (returns copies); a `kind` that is not in the vocabulary is dropped,
 * a valid one is kept untouched, and nothing is called when no card needs a label.
 */
export async function labelMissingCardKinds<C extends Card>(token: string, cards: C[], label: typeof labelDsCardKinds = labelDsCardKinds): Promise<C[]> {
  const out = cards.map((c) => {
    if (!c || typeof c !== 'object' || c.kind === undefined || isSlideKind(c.kind)) return c
    const { kind: _drop, ...rest } = c
    return rest as C
  })
  const todo = out
    .map((c, i) => ({ c, key: String(i) }))
    .filter(({ c }) => c && typeof c === 'object' && !isSlideKind(c.kind) && SLIDE_GROUP.test(fold(c.group)) && typeof c.html === 'string')
  if (!todo.length) return out
  let kinds: Record<string, string> = {}
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    kinds = await Promise.race([
      label(token, todo.map(({ c, key }) => ({ id: key, title: c.title, group: c.group, description: c.description, text: visibleText(c.html) })) as never),
      new Promise<Record<string, string>>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), LABEL_TIMEOUT_MS)
      }),
    ])
  } catch {
    return out
  } finally {
    if (timer) clearTimeout(timer)
  }
  for (const { key } of todo) {
    const k = kinds[key]
    if (isSlideKind(k)) out[Number(key)] = { ...(out[Number(key)] as C), kind: k }
  }
  return out
}
