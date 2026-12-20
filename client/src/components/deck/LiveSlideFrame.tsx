import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { buildSlideDocument, SLIDE_STAGE_W as STAGE_W, SLIDE_STAGE_H as STAGE_H } from '../../../../shared/slideDocument.ts'
import type { FrameTemplate } from '../../../../shared/slideDocument.ts'
import { isLiveReady, readyNonceOf, trimIncompleteTag } from './liveSlide.ts'

// The slide being written, painted part by part (live build). ONE persistent iframe: the document is built once
// (the same builder every slide surface uses, mode 'live') and each update only swaps the section's content through a tiny
// postMessage runtime — no navigation, so it adds no history entry and does not flash. Updates are throttled to
// 200 ms with the last one always delivered.
//
// What arrives is already sanitized by the server with the finished slide's sanitizer (server/deckSlideStream.ts), and
// the document carries a CSP that allows only the runtime's own script (a nonce), data: images and inline styles: a
// half-streamed <img src=https://…> or an inline handler cannot run even if one slipped through. The finished slide
// replaces this frame through the normal path (HtmlSlideFrame), sanitized as always.

const THROTTLE_MS = 200

const DEFAULT_BG = '#0e1a1f'
// The background comes from a prop and lands inside a stylesheet rule, next to the sizing variables: a value that is not a
// well-formed colour (an unbalanced `expression(`, a brace, a semicolon, `</style>`) would swallow or end that rule. So it is
// matched against a strict allowlist, whole-string and case-insensitive, and anything else falls back to the default:
// hex (3/4/6/8 digits), the RGB and HSL colour functions with 3-4 numeric args and balanced parens, CSS named colours, and var(--token).
const NUM = String.raw`-?(?:\d+\.?\d*|\.\d+)(?:%|deg|grad|rad|turn)?`
const COLOR_FN = new RegExp(String.raw`^(?:rgba?|hsla?)\(\s*${NUM}(?:\s*[,/]?\s*${NUM}){2,3}\s*\)$`, 'i')
const COLOR_HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const COLOR_VAR = /^var\(\s*--[a-z0-9_-]+\s*\)$/i
const COLOR_NAMES = new Set(
  (
    'transparent currentcolor aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan ' +
    'darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet ' +
    'deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush ' +
    'lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen ' +
    'linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace ' +
    'olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen ' +
    'seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen'
  ).split(' '),
)
export const safeColor = (c: unknown): string => {
  const v = typeof c === 'string' ? c.trim() : ''
  return v.length <= 64 && (COLOR_HEX.test(v) || COLOR_FN.test(v) || COLOR_VAR.test(v) || COLOR_NAMES.has(v.toLowerCase())) ? v : DEFAULT_BG
}

// per-frame nonce: the CSP below lets only this script run
const nonce = () => Math.random().toString(36).slice(2) + Date.now().toString(36)

/* data:start script injected into the sandboxed slide iframe: it runs outside the app's token scope */
const runtime = (n: string) => `<script nonce="${n}">
window.addEventListener('message', function (e) {
  var m = e.data;
  if (!m || m.prismLive !== true || typeof m.html !== 'string') return;
  var s = document.querySelector('section');
  if (!s) return;
  // the slide's own <section> attributes (style, class) ride in the first tag; the content goes inside
  var d = new DOMParser().parseFromString('<!doctype html><body>' + m.html, 'text/html').body.firstElementChild;
  if (d && d.tagName === 'SECTION') {
    for (var i = s.attributes.length - 1; i >= 0; i--) s.removeAttribute(s.attributes[i].name);
    for (var j = 0; j < d.attributes.length; j++) s.setAttribute(d.attributes[j].name, d.attributes[j].value);
    s.innerHTML = d.innerHTML;
  }
  parent.postMessage({ prismLive: 'painted' }, '*');
});
parent.postMessage({ prismLive: 'ready', nonce: '${n}' }, '*');
</script>`
/* data:end */

const CSP = (n: string) => `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'nonce-${n}'">`

interface LiveSlideFrameProps {
  /** The slide's partial HTML so far (server-sanitized, append-only). */
  html: string
  template?: FrameTemplate | null
  title?: string
  className?: string
  background?: string
}

export default function LiveSlideFrame({ html, template, title = 'slide', className = '', background = DEFAULT_BG }: LiveSlideFrameProps) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [scale, setScale] = useState(0.5)
  // Runtime values ride as custom properties declared in a <style> scoped by a generated class (no inline style prop, and unlike
  // a ref they are part of server-rendered markup); the classes below read them.
  const scope = `lsf${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  const vars = `.${scope}{--live-bg:${safeColor(background)};--live-w:${STAGE_W}px;--live-h:${STAGE_H}px;--live-scale:${scale}}`
  // the document is built once per template: a new partial never rebuilds it (the template arriving mid-build does)
  const { srcDoc, docNonce } = useMemo(() => {
    const n = nonce()
    const doc = buildSlideDocument('<section class="slide"></section>', template, { version: 2, mode: 'live', bodyEnd: runtime(n) })
    return { srcDoc: doc.replace('<head><meta charset="utf-8">', `<head><meta charset="utf-8">\n${CSP(n)}`), docNonce: n }
  }, [template])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const update = () => setScale(el.clientWidth / STAGE_W)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Which document last said "ready". Ready is DERIVED: the document the frame shows now must be the one that said it,
  // so a swap (template arriving mid-build) is not-ready in the same render, with no effect in between that could lose
  // the new document's message. The listener is attached in a layout effect, once: before the browser can load the
  // iframe, never torn down while a document is loading.
  const [readyNonce, setReadyNonce] = useState<string | null>(null)
  const ready = isLiveReady(readyNonce, docNonce)
  useLayoutEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.source !== frameRef.current?.contentWindow) return
      const n = readyNonceOf(e.data)
      if (n) setReadyNonce(n)
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [])

  // throttle: at most one paint per THROTTLE_MS; the latest html always goes out
  const latest = useRef(html)
  latest.current = html
  const lastSent = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (!ready) return
    const send = () => {
      timer.current = null
      lastSent.current = Date.now()
      frameRef.current?.contentWindow?.postMessage({ prismLive: true, html: trimIncompleteTag(latest.current) }, '*')
    }
    if (timer.current) return // a paint is already scheduled and will read the newest html
    const wait = Math.max(0, THROTTLE_MS - (Date.now() - lastSent.current))
    timer.current = setTimeout(send, wait)
  }, [html, ready])
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )

  return (
    <div
      ref={wrapRef}
      role="group"
      aria-label={title}
      aria-busy="true"
      data-live-slide=""
      className={`w-full overflow-hidden aspect-video bg-[var(--live-bg)] ${scope} ${className}`}
    >
      <style>{vars}</style>
      <iframe
        ref={frameRef}
        title={title}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        tabIndex={-1}
        className="border-0 origin-top-left pointer-events-none w-[var(--live-w)] h-[var(--live-h)] [transform:scale(var(--live-scale))]"
      />
    </div>
  )
}
