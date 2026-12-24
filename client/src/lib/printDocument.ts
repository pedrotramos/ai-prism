// "Export to PDF" for the Document Studio = the browser's print pipeline over a clean copy of the
// rendered document. The studio lives in a fixed, multi-pane modal; hiding the other panes with
// `visibility:hidden` keeps their layout boxes, which pushed the document into a narrow column on
// the right and added blank pages. Instead the document is cloned into a direct child of <body> and
// every other body child is `display:none` while printing (see `html.doc-printing` in index.css).
const ROOT_ID = 'doc-print-root'
const PRINTING_CLASS = 'doc-printing'

let pending: (() => void) | null = null

export function printDocumentArea(area: HTMLElement | null | undefined): void {
  if (!area) return
  const doc = area.ownerDocument
  const win = doc.defaultView
  if (!win) return
  pending?.() // a previous export whose afterprint never fired: restore the theme first
  doc.getElementById(ROOT_ID)?.remove()
  const root = doc.createElement('div')
  root.id = ROOT_ID
  root.className = 'prose-chat prose-doc'
  root.innerHTML = area.innerHTML
  doc.body.appendChild(root)
  // print on the light tokens whatever the screen theme (inline code, tables, quotes, borders all read tokens)
  const html = doc.documentElement
  const prevTheme = html.getAttribute('data-theme')
  html.setAttribute('data-theme', 'light')
  html.classList.add(PRINTING_CLASS)
  const cleanup = () => {
    win.removeEventListener('afterprint', cleanup)
    pending = null
    html.classList.remove(PRINTING_CLASS)
    if (prevTheme === null) html.removeAttribute('data-theme')
    else html.setAttribute('data-theme', prevTheme)
    root.remove()
  }
  win.addEventListener('afterprint', cleanup)
  pending = cleanup
  win.print()
}
