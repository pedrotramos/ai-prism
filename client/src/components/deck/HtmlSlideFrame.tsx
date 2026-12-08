import { useEffect, useMemo, useRef, useState } from 'react'
import { buildDeckAssetMap, resolveDeckAssets, DECK_ASSET_FALLBACK_CSS } from '../../lib/deckAssets.ts'
import { useResolvedDeckCharts } from '../../lib/deckCharts.ts'
import { buildDeckTokenStyle } from '../../../../shared/deckTokenStyle.ts'
import type { FrameTemplate } from '../../../../shared/deckTokenStyle.ts'

// The token CSS moved to shared/deckTokenStyle.ts (the server composes artifact thumbnails with it); re-exported so the studio and the editor keep their import.
export { buildDeckTokenStyle }
export type { FrameTemplate }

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
const STAGE_W = 1280
const STAGE_H = 720

interface HtmlSlideFrameProps {
  html?: string | null
  template?: FrameTemplate | null
  title?: string
  className?: string
  background?: string
  decorative?: boolean
}

// Wrap a single <section> into a full sandbox document at fixed stage size, with
// the token style at the top of <head> so brand vars resolve.
function buildSrcDoc(sectionHtml: string, tokenStyle: string) {
  return `<!doctype html><html><head><meta charset="utf-8">
<style data-ds-tokens>${tokenStyle}</style>
<style>
  html,body{margin:0;padding:0;width:${STAGE_W}px;height:${STAGE_H}px;overflow:hidden;
    background:var(--background,#fff);font-family:var(--font-body,var(--font-sans,system-ui));}
  /* the slide fills the stage; the model's own section styles layer on top */
  section.slide,section{box-sizing:border-box;width:${STAGE_W}px;height:${STAGE_H}px;
    position:relative;overflow:hidden;}
  ${DECK_ASSET_FALLBACK_CSS}
</style>
</head><body>${sectionHtml || ''}</body></html>`
}

// `decorative` (thumbnails): the frame is a picture of a slide the
// surrounding button already names, so it is skipped by Tab and screen readers.
export default function HtmlSlideFrame({ html, template, title = 'slide', className = '', background = '#0e1a1f', decorative = false }: HtmlSlideFrameProps) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(0.5)
  const tokenStyle = useMemo(() => buildDeckTokenStyle(template), [template])
  // resolve DS asset placeholders (data-ds-asset-id / data-ds-logo) to the
  // brand's real inlined art before painting — kept symbolic in the stored HTML
  const assetMap = useMemo(() => buildDeckAssetMap(template), [template])
  // chart placeholders (data-prism-chart) are drawn with the template's theme; ECharts loads only when a slide has one
  const charted = useResolvedDeckCharts(html, template)
  const resolvedHtml = useMemo(() => resolveDeckAssets(charted, assetMap), [charted, assetMap])
  const srcDoc = useMemo(() => buildSrcDoc(resolvedHtml, tokenStyle), [resolvedHtml, tokenStyle])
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
