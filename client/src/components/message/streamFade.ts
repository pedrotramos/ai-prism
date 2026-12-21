// smooth-stream fade-in: the text the pacer reveals this frame fades in; text already on screen is never touched again.
//
// The live tail of a streaming answer is re-parsed every frame, and React reconciles its output into the same DOM. A rehype plugin wraps the
// rendered text in <span class="sf"> cut at the end of every previous frame: the new text of a frame lands in a span of its own (a new DOM node, so
// its CSS animation runs once, on mount) and the spans of earlier frames keep their index and text, so React leaves them alone (no re-animation, no
// re-mount, no flicker). Once a span's animation is over (SETTLE_MS) it is dropped back to plain text, so a long block holds a handful of spans, not
// one per frame. Code blocks (<pre>) are skipped: a snippet is never wrapped, so copy, wrap and scroll behave as before.
//
// Offsets are positions in the RENDERED text (the concatenation of the hast text nodes, in document order), not in the markdown source.

/** a span is plain text again this long after its frame (ms): a little over the CSS animation */
export const SETTLE_MS = 400

export interface FadeState {
  /** rendered text before this offset is plain (its fade is over) */
  settled: number
  /** a new span starts at each of these offsets (ascending), `t` is when the frame that ended there was committed */
  cuts: { at: number; t: number }[]
  /** the rendered text length of the last render (written by the plugin, read by commitFade) */
  total: number
}
export const newFadeState = (): FadeState => ({ settled: 0, cuts: [], total: 0 })

// elements whose children are structure, not flow: a <span> there would be invalid DOM (and a whitespace node is not worth a fade)
const STRUCTURAL = new Set(['ul', 'ol', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'colgroup', 'dl', 'select', 'pre'])

interface HNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HNode[]
}

/** the rehype plugin factory: `fadePlugin(state)` is passed as `[() => tree => ...]`-style plugin (call it to get the transformer) */
export function fadePlugin(state: FadeState) {
  return () => (tree: HNode) => {
    const bounds = [state.settled, ...state.cuts.map((c) => c.at)]
    let offset = 0
    const visit = (node: HNode, parent: HNode | null) => {
      if (!node.children) return
      if (node.tagName === 'pre') return // not wrapped, not counted
      const out: HNode[] = []
      for (const child of node.children) {
        if (child.type === 'text' && typeof child.value === 'string') {
          const v = child.value
          const start = offset
          offset += v.length
          if (!v.trim() || STRUCTURAL.has(node.tagName || '') || !v) {
            out.push(child)
            continue
          }
          let from = 0
          for (const b of bounds) {
            const rel = b - start
            if (rel > from && rel < v.length) {
              out.push(piece(v.slice(from, rel), start + rel <= state.settled))
              from = rel
            }
          }
          out.push(piece(v.slice(from), start + v.length <= state.settled))
          continue
        }
        visit(child, node)
        out.push(child)
      }
      node.children = out
      void parent
    }
    visit(tree, null)
    state.total = offset
  }
}

function piece(value: string, plain: boolean): HNode {
  const t: HNode = { type: 'text', value }
  return plain ? t : { type: 'element', tagName: 'span', properties: { className: ['sf'] }, children: [t] }
}

/** After a render has been committed to the DOM: close its frame (the next frame's text starts after it) and settle what has finished fading. */
export function commitFade(state: FadeState, now: number): void {
  const { total } = state
  state.cuts = state.cuts.filter((c) => c.at < total)
  if (state.settled > total) state.settled = total
  const lastAt = state.cuts.length ? state.cuts[state.cuts.length - 1]!.at : state.settled
  if (total > lastAt) state.cuts.push({ at: total, t: now })
  let settled = state.settled
  for (const c of state.cuts) if (c.t <= now - SETTLE_MS) settled = c.at
  if (settled > state.settled) {
    state.settled = settled
    state.cuts = state.cuts.filter((c) => c.at > settled)
  }
}
