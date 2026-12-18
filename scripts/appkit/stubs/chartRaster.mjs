// The legacy rollback bundle (server-dist/legacy.cjs) does not carry the chart rasterizer: ECharts + zrender add ~0.8 MB and the bundle is already
// at the 10 MB Apps limit (docs/adr/0001-appkit.md). A chart Excel cannot draw stays the table plus its note there, which is what it was before CH8.
// The AppKit bundle (the default) has the real server/chartRaster.ts.
export async function rasterizeChart() {
  return null
}
// the .pptx export draws the PNG fallback of an SVG picture with rasterizeSvg (server/decks.ts); without the rasterizer it keeps a valid blank PNG there
export async function rasterizeSvg() {
  throw new Error('rasterizer unavailable')
}
