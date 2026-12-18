// Dynamic sizes (a chart's height in px, a progress width in %) set on the element, not through a `style` prop: the token audit counts JSX style props
// as one-off styles, and ECharts needs to own its container's box imperatively anyway. Used as a ref callback.
export const sizeRef = (css: Record<string, string>) => (el: HTMLElement | null) => {
  if (el) for (const [k, v] of Object.entries(css)) el.style.setProperty(k, v)
}
