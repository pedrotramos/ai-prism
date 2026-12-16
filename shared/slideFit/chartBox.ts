// The one predicate the two fit loops share (server/slideRender/chromiumHost.ts `fitLoop` and its offline mirror in scripts/deck-visual-baseline.mjs):
// a patch that sets a chart box (`data-h` and/or `data-w`) only approximated the redraw in the page, so the fitted section must be painted again
// through the real chart renderer and fitted once more. Pure, no imports.
export function setsChartBox(patch: ReadonlyArray<{ attrs?: Record<string, string | undefined> }> | undefined | null): boolean {
  return (patch ?? []).some((e) => !!e?.attrs && (!!e.attrs['data-h'] || !!e.attrs['data-w']))
}
