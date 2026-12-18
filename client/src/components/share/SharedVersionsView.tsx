import { useEffect, useId, useMemo, useState } from 'react'
import * as Icon from '../Icons.tsx'
import Markdown from '../message/Markdown.tsx'
import HtmlSlideFrame from '../deck/HtmlSlideFrame.tsx'
import type { FrameTemplate } from '../deck/HtmlSlideFrame.tsx'
import { getJSON } from '../../api.ts'
import { makeDeckChartResolver } from '../../lib/deckCharts.ts'
import { useI18n } from '../../lib/i18n.tsx'
import { shortMessageDate } from '../../lib/date.ts'
import { ghostBtn, primaryBtn, selectCls } from '../projects/ui.tsx'
import { ShareApiError, shareApi } from './shareApi.ts'
import type { ReceivedShare, VersionFull } from './shareApi.ts'
import { shareErrorKey } from './shareLogic.ts'
import { deckDocVersion } from '../../../../shared/slideDocument.ts'

// A received `versions` share (versioning-v5, design-versioning.md §4.8): read only, and ONLY the versions the owner listed. The reader switches between them,
// exports the one she is looking at (a deck is rendered here and its paint-ops are posted, as the studio does for the head) and can make her own copy of it.
// There is no head here and no id of the artifact: the server never sends either. EVERY failure to read a version is the same page text.
interface Props {
  token: string
  share: ReceivedShare
  /** the page header (back, menu) the parent draws */
  header: React.ReactNode
  onOpenArtifacts: () => void
}

const who = (email: string | null | undefined) => (email ? email.split('@')[0] || email : '')
const slideHtml = (s: unknown): string => (typeof s === 'string' ? s : typeof (s as { html?: unknown } | null)?.html === 'string' ? ((s as { html: string }).html) : '')
const safeName = (t: string, fb: string) => (t || fb).replace(/[^\w-]+/g, '_').slice(0, 60) || fb

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

export default function SharedVersionsView({ token, share, header, onOpenArtifacts }: Props) {
  const { t, locale } = useI18n()
  const titleId = useId()
  const pickId = useId()
  const versions = share.versions ?? []
  const [no, setNo] = useState<number>(versions[0]?.versionNo ?? 0)
  const [version, setVersion] = useState<VersionFull | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [template, setTemplate] = useState<FrameTemplate | null>(null)
  const [busy, setBusy] = useState<'export' | 'copy' | null>(null)
  const [error, setError] = useState<{ what: 'export' | 'copy'; e: ShareApiError } | null>(null)
  const kind = share.artifact?.kind

  // the version being looked at (a stale answer of a version already left is dropped)
  useEffect(() => {
    if (!no) return undefined
    let cancelled = false
    setVersion(null)
    setLoadError(false)
    setError(null)
    shareApi.version(token, no).then(
      (v) => !cancelled && setVersion(v),
      () => !cancelled && setLoadError(true)
    )
    return () => {
      cancelled = true
    }
  }, [token, no])

  // a deck wears the reader's own selected design system, like any deck she opens
  useEffect(() => {
    if (kind !== 'deck') return undefined
    let cancelled = false
    getJSON<{ template?: FrameTemplate | null }>('/api/deck-templates/selected').then(
      (r) => !cancelled && setTemplate(r.template || null),
      () => {}
    )
    return () => {
      cancelled = true
    }
  }, [kind])
  const slides = useMemo(() => (version?.kind === 'deck' && Array.isArray(version.content?.slides) ? version.content.slides.map(slideHtml) : []), [version])

  const run = async (what: 'export' | 'copy', fn: () => Promise<void>) => {
    setBusy(what)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError({ what, e: e instanceof ShareApiError ? e : new ShareApiError(0, 'network') })
    } finally {
      setBusy(null)
    }
  }
  const exportDeck = (fontMode: 'universal' | 'brand') =>
    run('export', async () => {
      // the ops come off THIS version's rendered slides (never the head's), as the server's slide-count guard expects
      const chartResolver = await makeDeckChartResolver(template, t, locale, slides) // the geometry of any map loads first: never rasterized empty
      const { extractOpsFromSlides } = await import('../../lib/domToSlideOps.ts') // export-only: loaded on demand
      const ops = await extractOpsFromSlides(slides, template, { fontMode, chartResolver, docVersion: deckDocVersion(version?.content as { meta?: { docVersion?: unknown } } | undefined) })
      download(await shareApi.exportDeckVersion(token, no, ops, fontMode === 'brand'), `${safeName(version?.title ?? share.title ?? '', 'apresentacao')}.pptx`)
    })
  const exportGet = (format: string | undefined, ext: string) =>
    run('export', async () => {
      const r = await fetch(shareApi.versionExportUrl(token, no, format))
      if (!r.ok) throw new ShareApiError(r.status, (await r.json().catch(() => ({})))?.error)
      download(await r.blob(), `${safeName(version?.title ?? share.title ?? '', 'artefato')}.${ext}`)
    })
  const copy = () =>
    run('copy', async () => {
      await shareApi.fork(token, no)
      onOpenArtifacts()
    })

  const sheets = version?.kind === 'spreadsheet' && Array.isArray(version.content?.spec?.sheets) ? version.content.spec.sheets.length : 0
  return (
    <main aria-labelledby={titleId} className="flex-1 min-w-0 flex flex-col overflow-y-auto">
      {header}
      <div className="w-full max-w-3xl mx-auto px-4 md:px-8 py-6 md:py-8 space-y-5">
        <div className="space-y-1">
          <h1 id={titleId} tabIndex={-1} className="text-heading font-bold text-[var(--text)] break-words">{share.title}</h1>
          <p className="text-label text-[var(--muted)]">{share.expiresAt ? t('share.shared.banner', { name: who(share.owner), when: shortMessageDate(share.expiresAt, locale) }) : t('share.shared.bannerNever', { name: who(share.owner) })}</p>
          <p className="text-label text-[var(--muted)]">{t('share.shared.versionsOnly', { name: who(share.owner) })}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={pickId} className="text-label font-semibold text-[var(--text)]">{t('share.shared.versionPick')}</label>
          <select id={pickId} value={no} onChange={(e) => setNo(Number(e.target.value))} className={selectCls}>
            {versions.map((v) => (
              <option key={v.versionNo} value={v.versionNo}>
                {t('share.versions.item', { n: v.versionNo })} · {v.title}
              </option>
            ))}
          </select>
          <button type="button" className={primaryBtn} onClick={() => void copy()} disabled={!version || busy !== null}>
            <Icon.Copy size={16} /> {busy === 'copy' ? t('share.shared.copying') : t('share.shared.copyVersion', { n: no })}
          </button>
          {version?.kind === 'deck' && (
            <button type="button" className={ghostBtn} onClick={() => void exportDeck('universal')} disabled={busy !== null || slides.length === 0}>
              {busy === 'export' ? t('share.shared.exporting') : t('share.shared.exportPptx')}
            </button>
          )}
          {version?.kind === 'document' && (
            <>
              <button type="button" className={ghostBtn} onClick={() => void exportGet(undefined, 'docx')} disabled={busy !== null}>{t('share.shared.exportDocx')}</button>
              <button type="button" className={ghostBtn} onClick={() => void exportGet('md', 'md')} disabled={busy !== null}>{t('share.shared.exportMd')}</button>
            </>
          )}
          {version?.kind === 'spreadsheet' && (
            <button type="button" className={ghostBtn} onClick={() => void exportGet(undefined, 'xlsx')} disabled={busy !== null}>{t('share.shared.exportXlsx')}</button>
          )}
        </div>
        {error && (
          <p role="alert" className="flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--danger-soft)] px-3 py-2.5 text-body font-semibold text-[var(--text)]">
            <Icon.AlertTriangle size={16} className="shrink-0 mt-0.5 text-[var(--danger)]" /> {t(error.what === 'export' ? 'share.shared.exportError' : shareErrorKey(error.e))}
          </p>
        )}

        {loadError ? (
          <p role="alert" className="text-body text-[var(--muted)]">{t('share.shared.versionError')}</p>
        ) : !version ? (
          <p role="status" className="text-body text-[var(--muted)]">{t('share.shared.versionLoading')}</p>
        ) : version.kind === 'document' ? (
          <Markdown text={typeof version.content?.markdown === 'string' ? version.content.markdown : ''} streaming={false} />
        ) : version.kind === 'deck' ? (
          <ol aria-label={version.title} className="space-y-3">
            {slides.map((html, i) => (
              <li key={i} className="rounded-card border border-[var(--border)] overflow-hidden">
                <HtmlSlideFrame html={html} template={template} docVersion={deckDocVersion(version.content as { meta?: { docVersion?: unknown } } | undefined)} title={`${version.title} · ${i + 1}`} />
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-label text-[var(--muted)]">{t('share.shared.sheets', { n: sheets })} · {t('share.shared.frozen')}</p>
        )}
      </div>
    </main>
  )
}
