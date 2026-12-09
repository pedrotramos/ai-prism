// Runs the checker inside a rendered page from Node (Playwright, the render host).
// The page can carry a no-script CSP: Runtime.evaluate over CDP is not subject to
// it, so the checker and axe-core are injected as evaluated source, never as a
// <script> element. axe-core is bundled unmodified (MPL-2.0, see THIRD_PARTY_NOTICES.md).
import axe from 'axe-core'
import { lintSlide } from './lintSlide.ts'
import type { LintOptions, LintReport } from './types.ts'

/** Source of `lintSlide`, self-contained, to be evaluated in the page. */
export const LINT_SCRIPT = `(${lintSlide.toString()})`

export interface EvaluatingPage {
  evaluate: <R>(pageFunction: string) => Promise<R>
}

export async function lintInPage(page: EvaluatingPage, opts: LintOptions): Promise<LintReport> {
  const hasAxe = await page.evaluate<boolean>('typeof window.axe !== "undefined"')
  if (!hasAxe) await page.evaluate<void>(axe.source)
  return page.evaluate<LintReport>(`${LINT_SCRIPT}(document, ${JSON.stringify(opts)})`)
}
