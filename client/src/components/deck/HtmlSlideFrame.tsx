import { useEffect, useMemo, useRef, useState } from 'react'
import { buildSlideDocument, SLIDE_STAGE_W as STAGE_W, SLIDE_STAGE_H as STAGE_H } from '../../../../shared/slideDocument.ts'
import type { FrameTemplate, SlideDocVersion } from '../../../../shared/slideDocument.ts'
import { useResolvedDeckCharts } from '../../lib/deckCharts.ts'
import { buildDeckTokenStyle } from '../../../../shared/deckTokenStyle.ts'

// Importers keep reaching the template type through this module.
export type { FrameTemplate }
// The token CSS lives in shared/deckTokenStyle.ts (the server composes artifact thumbnails with it); re-exported so existing imports keep working.
export { buildDeckTokenStyle }

// Pure-HTML deck engine (feat/deck-html-engine): render ONE model-authored
// <section> slide as a scaled, sandboxed 1280×720 iframe with the design
// system's tokens/fonts injected — the same mechanism the DS specimen cards use
// (buildTokenStyle/withTokens in DeckTemplateInspector.jsx), reused here so a
// generated slide resolves var(--…) against the brand exactly like the DS's own
// example slides. WYSIWYG: what you see IS the HTML that exports.
//
// This is deliberately dumb — no fitting engine, no absolute-box tree. The slide
// flows in real HTML, which is the whole point of the pivot (kills word-per-line).

// Changing `srcdoc` on a live iframe is a navigation of that frame: it adds a
// session-history entry, so the browser/phone Back first walks the hidden frame
// back through earlier slides (the page sees no popstate and Back seems dead).
// A new document gets a new iframe element instead (key), which adds none.
let frameSeq = 0

interface HtmlSlideFrameProps {
  html?: string | null
  template?: FrameTemplate | null
  title?: string
  className?: string
  background?: string
  decorative?: boolean
  /** the slide document the deck was made in (meta.docVersion): 2 loads the DS stylesheet layer, 1 (absent) is the tokens-only look old decks keep */
  docVersion?: SlideDocVersion
}

// `decorative` (thumbnails): the frame is a picture of a slide the
// surrounding button already names, so it is skipped by Tab and screen readers.
export default function HtmlSlideFrame({ html, template, title = 'slide', className = '', background = '#0e1a1f', decorative = false, docVersion = 1 }: HtmlSlideFrameProps) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(0.5)
  // chart placeholders (data-prism-chart) are drawn with the template's theme; ECharts loads only when a slide has one
  const charted = useResolvedDeckCharts(html, template)
  // the builder owns the DS tokens and resolves the asset placeholders (data-ds-asset-id / data-ds-logo) to the brand's real art; the stored HTML stays symbolic
  const srcDoc = useMemo(() => buildSlideDocument(charted, template, { version: docVersion, mode: 'view' }), [charted, template, docVersion])
  const frameKey = useMemo(() => ++frameSeq, [srcDoc]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!wrapRef.current) return
    const el = wrapRef.current
    const update = () => setScale(el.clientWidth / STAGE_W)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  return (
    // The preview is one keyboard stop and it is the WRAPPER that takes it: focus
    // that lands inside a sandboxed iframe never matches :focus/:focus-visible on the
    // iframe element, so the ring (the app-wide :focus-visible token; inset, because
    // the wrapper clips) could not be drawn there.
    <div
      ref={wrapRef}
      {...(decorative ? {} : { tabIndex: 0, role: 'group', 'aria-label': title, 'data-slide-preview': '' })}
      className={`w-full overflow-hidden ${decorative ? '' : 'focus-visible:-outline-offset-2'} ${className}`}
      /* data */ style={{ aspectRatio: '16/9', background }}
    >
      <iframe
        key={frameKey}
        title={title}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        tabIndex={-1}
        aria-hidden={decorative || undefined}
        className="border-0 origin-top-left"
        /* data */ style={{ width: STAGE_W, height: STAGE_H, transform: `scale(${scale})`, pointerEvents: 'none' }}
      />
    </div>
  )
}
