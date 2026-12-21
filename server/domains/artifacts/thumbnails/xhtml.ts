// A slide's HTML as XHTML that is safe inside an SVG <foreignObject> (design-charts §5.6): parsed with htmlparser2, neutralized, serialized as XML with dom-serializer.
// A thumbnail is shown as an <img>, where nothing runs and nothing loads from the network; this module still strips every way out (script, handlers, remote URLs) so the
// SVG is also harmless when it is opened directly (the response CSP is the second belt). CSS goes in CDATA so a `>` or `&` in a rule cannot break the XML.
import { parseDocument } from 'htmlparser2'
import render from 'dom-serializer'
import { CDATA, Element, Text, isTag } from 'domhandler'
import type { ChildNode } from 'domhandler'

const XHTML_NS = 'http://www.w3.org/1999/xhtml'
const SVG_NS = 'http://www.w3.org/2000/svg'

/** Elements that never reach a thumbnail: executable, embedding, navigating, loading or animating a URL. */
const DROP_ELEMENTS = new Set([
  'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'link', 'meta', 'base', 'form', 'noscript', 'template', 'audio', 'video', 'source', 'track', 'portal',
  'foreignobject', 'animate', 'set', 'animatetransform', 'animatemotion', 'title', 'head',
])
/** Attributes that carry a URL: kept only when the value is a data: image or font, or a fragment. */
const URL_ATTRS = new Set(['href', 'src', 'srcset', 'poster', 'action', 'formaction', 'data', 'background', 'ping', 'cite', 'longdesc', 'manifest', 'codebase', 'icon'])
const SAFE_URL = /^\s*(?:data:(?:image\/(?:png|jpe?g|gif|webp|avif|svg\+xml)|font\/[\w.+-]+|application\/font[\w.+-]*)[;,]|#)/i
const ATTR_NAME = /^[A-Za-z_][\w.-]*$/
// eslint-disable-next-line no-control-regex
const XML_ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** CSS with no @import, no remote url() (a data: url stays), no legacy script hooks. A CSS escape keeps `]]>` from ending the CDATA. */
export function neutralizeCss(css: string): string {
  return css
    .replace(/@import\b[^;{}]*;?/gi, '')
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s][^)]*?))\s*\)/gi, (m, a, b, c) => (SAFE_URL.test(String(a ?? b ?? c ?? '')) ? m : 'url("")'))
    .replace(/expression\s*\(|-moz-binding\s*:|behavior\s*:|javascript\s*:/gi, '/*x*/')
    .replace(/\]\]>/g, ']]\\>')
}

function cleanAttrs(el: Element, boxes: boolean): void {
  const kept: Record<string, string> = {}
  for (const [name, raw] of Object.entries(el.attribs)) {
    const lower = name.toLowerCase()
    if (lower.startsWith('on') || !ATTR_NAME.test(name)) continue // handlers, namespaced (xlink:href), @click, :bind: not XML-safe or not allowed
    const value = String(raw ?? '')
    if (URL_ATTRS.has(lower)) {
      if (lower === 'srcset' || !SAFE_URL.test(value)) continue
    } else if (lower === 'style') {
      kept[name] = neutralizeCss(boxes ? value.replace(DATA_URL_IN_CSS, 'url("")') : value)
      continue
    } else if (/^\s*(?:javascript|vbscript)\s*:/i.test(value)) continue
    kept[name] = value
  }
  el.attribs = kept
}

function walk(nodes: ChildNode[], inSvg: boolean, boxes: boolean): ChildNode[] {
  const out: ChildNode[] = []
  for (const node of nodes) {
    if (node.type === 'text') {
      out.push(node)
      continue
    }
    if (!isTag(node)) continue // comments, directives, processing instructions, stray CDATA
    const name = node.name.toLowerCase()
    if (DROP_ELEMENTS.has(name)) continue
    if (name === 'style') {
      const raw = node.children.map((c) => (c.type === 'text' ? (c as Text).data : '')).join('')
      const css = neutralizeCss(boxes ? raw.replace(DATA_URL_IN_CSS, 'url("")') : raw)
      node.children = [new CDATA([new Text(css)])]
      cleanAttrs(node, boxes)
      out.push(node)
      continue
    }
    cleanAttrs(node, boxes)
    // over the size cap: an <img> becomes a neutral box of the same size, so the layout holds without the bytes
    if (boxes && name === 'img') {
      const box = new Element('div', { style: `display:inline-block;background:rgba(127,127,127,.25);${dim('width', node.attribs.width)}${dim('height', node.attribs.height)}${node.attribs.style ?? ''}` })
      out.push(box)
      continue
    }
    const svgHere = inSvg || name === 'svg'
    // inline SVG needs its own namespace once the slide is XML: without it the browser draws nothing
    if (name === 'svg' && !node.attribs.xmlns) node.attribs.xmlns = SVG_NS
    node.children = walk(node.children, svgHere, boxes)
    out.push(node)
  }
  return out
}

const DATA_URL_IN_CSS = /url\(\s*(?:"data:[^"]*"|'data:[^']*'|data:[^)]*)\s*\)/gi
const dim = (prop: string, v: string | undefined): string => (v && /^\d{1,4}(?:px)?$/.test(v) ? `${prop}:${/px$/.test(v) ? v : `${v}px`};` : '')

/**
 * The slide's HTML as well-formed XHTML (no wrapper element): script-free, handler-free, with no URL that is not a data: image, font or a fragment.
 * `boxes` (the size cap) swaps every image for a neutral box and drops every data: URL of a style.
 */
export function htmlToXhtml(html: string, { boxes = false }: { boxes?: boolean } = {}): string {
  const doc = parseDocument(html, { lowerCaseTags: false, lowerCaseAttributeNames: false, recognizeSelfClosing: true, decodeEntities: true })
  const nodes = walk(doc.children, false, boxes)
  return render(nodes, { xmlMode: true, encodeEntities: 'utf8', selfClosingTags: true }).replace(XML_ILLEGAL, '')
}

export { XHTML_NS, SVG_NS }
