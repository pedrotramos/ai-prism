// A deck's first slide as a 640x360 SVG thumbnail (design-charts §5.6). The slide is sanitized again (defense in depth), its DS assets and charts are resolved
// on the server, the DS tokens go in WITHOUT the webfonts (a card at 320 px reads fine in the system face, and the fonts would add hundreds of KB to every card),
// and the slide is wrapped in a foreignObject at its design size, 1280x720, scaled by the viewBox.
import { sanitizeHtmlDeck } from '../../chat/blocks.ts'
import { buildDeckAssetMap, resolveDeckAssets } from '../../../../shared/deckPlaceholders.ts'
import { buildDeckTokenStyle } from '../../../../shared/deckTokenStyle.ts'
import type { FrameTemplate } from '../../../../shared/deckTokenStyle.ts'
import { resolveDeckCharts } from '../../../../shared/deckChartPlaceholders.ts'
import { chartThemeFromTemplate } from '../../../../shared/chart/theme.ts'
import { renderChartSvg } from '../../../../shared/chart/svg.ts'
import { DEFAULT_CHART_STRINGS } from '../../../../shared/chart/describe.ts'
import { isMapType } from '../../../../shared/chart/support.ts'
import { THUMB_H, THUMB_W } from '../../../../shared/thumbnails.ts'
import { htmlToXhtml, neutralizeCss, SVG_NS, XHTML_NS } from './xhtml.ts'

/** A thumbnail over this many bytes first loses its data-URL images; still over, there is no thumbnail (the route answers 204). */
export const MAX_THUMB_BYTES = 600_000
const STAGE_W = 1280
const STAGE_H = 720

const BASE_CSS =
  `section{box-sizing:border-box;width:${STAGE_W}px;height:${STAGE_H}px;position:relative;overflow:hidden;margin:0}` +
  `img,svg{max-width:100%}p,h1,h2,h3,h4,ul,ol{margin:0}`

/** Charts draw with the template's theme; a map (its geometry loads in the browser) and anything the renderer cannot draw become their table. */
function drawCharts(html: string, template: FrameTemplate | null): string {
  if (!html.includes('data-prism-chart=') && !html.includes('data-prism-rows-hidden=')) return html
  try {
    const render: Parameters<typeof resolveDeckCharts>[2]['render'] = (spec, ctx) => {
      if (isMapType(spec.type)) throw new Error('map')
      return renderChartSvg(spec, ctx)
    }
    return resolveDeckCharts(html, chartThemeFromTemplate(template as never), { render, strings: DEFAULT_CHART_STRINGS })
  } catch {
    return html
  }
}

function frame(inner: string, tokenCss: string, template: FrameTemplate | null): string {
  void template
  const css = neutralizeCss(`${tokenCss}${BASE_CSS}`)
  return (
    `<svg xmlns="${SVG_NS}" width="${THUMB_W}" height="${THUMB_H}" viewBox="0 0 ${STAGE_W} ${STAGE_H}">` +
    `<foreignObject width="${STAGE_W}" height="${STAGE_H}">` +
    `<div xmlns="${XHTML_NS}" style="width:${STAGE_W}px;height:${STAGE_H}px;overflow:hidden;position:relative;background:var(--background,#fff);color:var(--ink,#1a1a1a);font-family:var(--font-body,var(--font-sans,system-ui,sans-serif))">` +
    `<style><![CDATA[${css}]]></style>${inner}</div></foreignObject></svg>`
  )
}

/** The thumbnail of `slide` (the stored first slide of the deck or of a version), or null when there is nothing to draw or it is over the cap. */
export function composeDeckThumbnail(slide: string | null | undefined, template: FrameTemplate | null): string | null {
  if (typeof slide !== 'string' || !slide.trim()) return null
  const clean = sanitizeHtmlDeck({ title: 'thumbnail', slides: [slide] })?.slides[0]
  if (!clean) return null
  const assets = template ? buildDeckAssetMap(template as never) : null
  const resolved = resolveDeckAssets(drawCharts(clean, template), assets)
  const tokens = buildDeckTokenStyle(template, { fonts: false })
  for (const boxes of [false, true]) {
    const svg = frame(htmlToXhtml(resolved, { boxes }), tokens, template)
    if (Buffer.byteLength(svg) <= MAX_THUMB_BYTES) return svg
  }
  return null
}
