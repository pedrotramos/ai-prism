// What the artifact routes (server/domains/artifacts/routes/artifactVersions.ts) and the share routes of a `versions` share (server/domains/artifacts/routes/shareVersions.ts) both do with one
// version once it has been READ under the caller's RLS: render it through the existing renderers and send it, or refuse with the same localized error.
// The read gate (and its 404) stays in each route; nothing here touches the database, so the two callers cannot drift in what they render.
import type { Request, Response } from 'express'
import { setArtifactHeaders } from '../domains/artifacts/artifactHeaders.ts'
import { sendVersionError } from './versionErrors.ts'
import type { getSelectedDeckTemplate as realGetTemplate } from '../db/deckTemplates.ts'
import type { renderXlsx as realRenderXlsx } from '../xlsx-export.ts'
import type { renderDocx as realRenderDocx } from '../docx-export.ts'
import type { renderPptxFromOps as realRenderPptxFromOps } from '../decks.ts'
import type { ArtifactVersion, VersionedKind } from '../../shared/artifactVersions.ts'

/** a name safe for a download, from a version's title */
export const safeName = (title: unknown, fallback: string) => String(title || fallback).replace(/[^\w-]+/g, '_').slice(0, 60) || fallback

/** Whether `?format=` fits the kind of a GET export (spreadsheet: xlsx; document: docx, md or markdown; '' is the default of each). A deck has no GET export. */
export const exportFormatOk = (kind: VersionedKind, fmt: string): boolean => (kind === 'spreadsheet' ? fmt === '' || fmt === 'xlsx' : fmt === '' || ['docx', 'md', 'markdown'].includes(fmt))

type Template = Awaited<ReturnType<typeof realGetTemplate>>
export interface ExportRenderers {
  renderXlsx: typeof realRenderXlsx
  renderDocx: typeof realRenderDocx
  renderPptxFromOps: typeof realRenderPptxFromOps
  getTemplate: () => Promise<Template>
}

/** Sends the spreadsheet (.xlsx) or document (.docx, or markdown) of an already-read version. The format is checked by the caller (exportFormatOk). */
export async function sendSheetOrDocExport(res: Response, v: ArtifactVersion, fmt: string, r: Pick<ExportRenderers, 'renderXlsx' | 'renderDocx' | 'getTemplate'>): Promise<void> {
  const content = (v.content && typeof v.content === 'object' ? v.content : {}) as Record<string, unknown>
  if (v.kind === 'spreadsheet') {
    // the workbook wears the caller's selected design system, as the head's export does
    const template = await r.getTemplate()
    const buf = await r.renderXlsx({ title: v.title, ...((content.spec && typeof content.spec === 'object' ? content.spec : {}) as object) } as never, template)
    setArtifactHeaders(res, { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: `${safeName(v.title, 'planilha')}.xlsx` })
    res.send(buf)
    return
  }
  const markdown = typeof content.markdown === 'string' ? content.markdown : ''
  if (fmt === 'md' || fmt === 'markdown') {
    setArtifactHeaders(res, { contentType: 'text/markdown; charset=utf-8', filename: `${safeName(v.title, 'documento')}.md` })
    res.send(markdown)
    return
  }
  const buf = await r.renderDocx({ title: v.title, markdown })
  setArtifactHeaders(res, { contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', filename: `${safeName(v.title, 'documento')}.docx` })
  res.send(buf)
}

/**
 * The POST export of a deck version (delta n): the client's paint-ops become the native .pptx of THIS version. Answers 400 no_slides, or 400 export_slides_mismatch
 * when the posted slide count is not the version's own (a client that extracted the ops off another deck, and the bound on the work), before the renderer or the
 * template are touched. Returns after sending.
 */
export async function sendDeckVersionPptx(req: Request, res: Response, v: ArtifactVersion, r: Pick<ExportRenderers, 'renderPptxFromOps' | 'getTemplate'>): Promise<void> {
  const slides = Array.isArray(req.body?.slides) ? req.body.slides : []
  if (!slides.length) return void sendVersionError(req, res, 400, 'no_slides')
  const stored = (v.content as { slides?: unknown } | null)?.slides
  if (slides.length !== (Array.isArray(stored) ? stored.length : 0) || !slides.every((s: unknown) => s != null && typeof s === 'object' && !Array.isArray(s))) return void sendVersionError(req, res, 400, 'export_slides_mismatch')
  // high-fidelity option: embed the design system's font files so the deck renders in the brand face where the font isn't installed
  const embedFonts = req.body?.embedFonts === true
  const template = embedFonts ? await r.getTemplate() : null
  const buf = await r.renderPptxFromOps({ title: v.title }, slides, { embedFonts, fontAssets: template?.fontAssets || [] })
  setArtifactHeaders(res, { contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', filename: `${safeName(v.title, 'apresentacao')}.pptx` })
  res.send(buf)
}
