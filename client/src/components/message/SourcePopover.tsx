import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, FocusEvent, ReactNode, Ref } from 'react'
import * as Icon from '../Icons.tsx'
import { useT, useI18n } from '../../lib/i18n.tsx'
import { toolsPopoverFit } from '../toolsPlacement.ts'
import { CitationsContext, resolveCite, safeHttpUrl, sourceNumber } from './citationMarks.ts'
import type { ClientSource, SourceKind, UncItem } from './citationMarks.ts'

type Translate = (key: string, vars?: Record<string, unknown>) => string

// ---- the disclosure popover (APG disclosure, non-modal) ----
// The popover holds links, so it cannot be an ARIA tooltip. The trigger is a button with aria-expanded and
// aria-controls; Enter or Space toggles it, Escape closes it and returns focus to the trigger, Tab moves into
// the links, and focus leaving the wrapper closes it. A mouse opens it after a short delay and keeps it open
// while the pointer is over the trigger or the panel (WCAG 1.4.13: dismissible, hoverable, persistent).
const HOVER_MS = 150
let closeOther: (() => void) | null = null

interface TriggerProps {
  ref: Ref<HTMLButtonElement>
  'aria-expanded': boolean
  'aria-controls': string
  onClick: () => void
}

export function Disclosure({ trigger, panelLabel, children }: { trigger: (p: TriggerProps) => ReactNode; panelLabel: string; children: ReactNode }) {
  const [mode, setMode] = useState<'closed' | 'hover' | 'pinned'>('closed')
  const open = mode !== 'closed'
  const wrapRef = useRef<HTMLSpanElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLSpanElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const modeRef = useRef(mode)
  modeRef.current = mode
  const panelId = useId()
  const close = useCallback(() => {
    clearTimeout(timer.current)
    setMode('closed')
  }, [])

  // one popover at a time
  useEffect(() => {
    if (!open) return
    if (closeOther && closeOther !== close) closeOther()
    closeOther = close
    return () => {
      if (closeOther === close) closeOther = null
    }
  }, [open, close])
  useEffect(() => () => clearTimeout(timer.current), [])

  // the room above and below the trigger decides the side and the height (same rule as the Tools picker)
  useLayoutEffect(() => {
    if (!open) return
    const place = () => {
      const trg = triggerRef.current?.getBoundingClientRect()
      const panel = panelRef.current
      if (!trg || !panel) return
      const vh = window.innerHeight
      const above = trg.top
      const below = vh - trg.bottom
      const fit = toolsPopoverFit({ placement: below < 280 && above > below ? 'up' : 'down', triggerTop: trg.top, triggerBottom: trg.bottom, viewportH: vh })
      panel.style.setProperty('--pop-max-h', `${Math.round(fit.maxHeight)}px`)
      const w = panel.offsetWidth
      const h = Math.min(panel.offsetHeight, fit.maxHeight)
      const x = Math.max(8, Math.min(trg.left + trg.width / 2 - w / 2, window.innerWidth - w - 8))
      const y = fit.side === 'down' ? trg.bottom + 8 : Math.max(8, trg.top - h - 8)
      panel.style.setProperty('--pop-x', `${Math.round(x)}px`)
      panel.style.setProperty('--pop-y', `${Math.round(y)}px`)
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open])

  // an outside press closes it (focus leaving by keyboard is handled by onBlur)
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) close()
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [open, close])

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || modeRef.current === 'closed') return
    e.stopPropagation()
    close()
    triggerRef.current?.focus()
  }
  const onBlur = (e: FocusEvent) => {
    const next = e.relatedTarget as Node | null
    if (next && !wrapRef.current?.contains(next)) close()
  }
  const later = (fn: () => void) => {
    clearTimeout(timer.current)
    timer.current = setTimeout(fn, HOVER_MS)
  }

  return (
    <span
      ref={wrapRef}
      className="pop-wrap"
      onPointerEnter={(e) => {
        if (e.pointerType !== 'mouse') return
        clearTimeout(timer.current)
        if (modeRef.current === 'closed') later(() => setMode((m) => (m === 'closed' ? 'hover' : m)))
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'mouse') return
        clearTimeout(timer.current)
        if (modeRef.current === 'hover') later(() => setMode((m) => (m === 'hover' ? 'closed' : m)))
      }}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    >
      {trigger({
        ref: triggerRef,
        'aria-expanded': open,
        'aria-controls': panelId,
        // a click on a hover-opened popover keeps it open; a click on a pinned one closes it
        onClick: () => setMode((m) => (m === 'pinned' ? 'closed' : 'pinned')),
      })}
      {open && (
        <span ref={panelRef} id={panelId} role="group" aria-label={panelLabel} data-source-popover className="src-pop">
          {children}
        </span>
      )}
    </span>
  )
}

// ---- source details ----
const KIND_KEY: Record<SourceKind, string> = {
  'uc-table': 'ucTable',
  genie: 'genie',
  document: 'document',
  index: 'index',
  web: 'web',
  file: 'file',
  'uc-function': 'ucFunction',
  mcp: 'mcp',
}
export const kindLabel = (t: Translate, kind: SourceKind, short = false): string => t(`message.sourceKind${short ? 'Short' : ''}.${KIND_KEY[kind] ?? 'mcp'}`)

export function SourceKindIcon({ kind, size = 14 }: { kind: SourceKind; size?: number }) {
  if (kind === 'web') return <Icon.Globe2 size={size} />
  if (kind === 'document' || kind === 'file') return <Icon.File size={size} />
  if (kind === 'uc-function') return <Icon.Wrench size={size} />
  if (kind === 'mcp') return <Icon.Plug size={size} />
  return <Icon.Database size={size} />
}

function formatDay(iso: string | undefined, locale: string): string | null {
  if (!iso) return null
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T00:00:00Z` : iso)
  if (Number.isNaN(d.getTime())) return null
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(d)
  } catch {
    return null
  }
}

// An outbound link: opens only on a click, never referred, never opener-linked, never prefetched.
function OutLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="src-pop-link" href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
      <Icon.Link size={13} />
      {children}
    </a>
  )
}

/** The popover body of one source: kind, title, where it came from, free facts and the links. Local data only. */
export function SourceDetails({ source }: { source: ClientSource }) {
  const t = useT() as Translate
  const { locale } = useI18n()
  const published = formatDay(source.publishedAt, locale)
  const explorer = safeHttpUrl(source.explorerUrl)
  const page = safeHttpUrl(source.url)
  const rows: Array<[string, string]> = []
  if (source.page) rows.push([t('message.source.page'), source.page])
  if (typeof source.rows === 'number') rows.push([t('message.source.rows'), source.rows.toLocaleString(locale)])
  if (published) rows.push([t('message.source.published'), published])
  return (
    <>
      <span className="src-pop-kind">
        <SourceKindIcon kind={source.kind} size={13} />
        {kindLabel(t, source.kind)}
      </span>
      <span className="src-pop-title">{source.title}</span>
      {source.fullName && source.fullName !== source.title && <span className="src-pop-via">{source.fullName}</span>}
      {source.via && <span className="src-pop-via">{source.via}</span>}
      {rows.length > 0 && (
        <span className="src-pop-meta">
          {rows.map(([k, v]) => (
            <span key={k} className="src-pop-row">
              <span className="src-pop-k">{k}</span>
              <span>{v}</span>
            </span>
          ))}
        </span>
      )}
      {explorer && <OutLink href={explorer}>{t('message.source.openExplorer')}</OutLink>}
      {page && <OutLink href={page}>{t('message.source.openPage')}</OutLink>}
    </>
  )
}

// ---- elements the markdown renderer maps `cite-mark` and `unc-mark` to ----
interface MarkProps {
  'data-ids'?: string
  'data-id'?: string
  'data-value'?: string
  'data-raw'?: string
}

/** A citation: one numbered chip per source the marker names; ids the message has no source for render nothing. */
export function CiteMark(props: MarkProps) {
  const t = useT() as Translate
  const ctx = useContext(CitationsContext)
  if (!ctx) return <>{props['data-raw']}</>
  const sources = resolveCite((props['data-ids'] || '').split(','), ctx)
  return (
    <>
      {sources.map((s) => {
        const n = sourceNumber(s, ctx)
        if (n == null) return null
        return (
          <Disclosure
            key={s.id}
            panelLabel={s.title}
            trigger={(p) => (
              <button
                {...p}
                type="button"
                data-cite-chip
                className="cite-chip"
                aria-label={t('message.cite.aria', { n, title: s.title, kind: kindLabel(t, s.kind) })}
              >
                {n}
              </button>
            )}
          >
            <SourceDetails source={s} />
          </Disclosure>
        )
      })}
    </>
  )
}

const levelWord = (t: Translate, c: UncItem['confidence']) => t(c === 'low' ? 'message.unc.levelLow' : 'message.unc.levelMedium')

/** A provisional value: the text with a dotted underline when the turn's uncertainty block describes it. */
export function UncMark(props: MarkProps) {
  const t = useT() as Translate
  const { locale } = useI18n()
  const ctx = useContext(CitationsContext)
  const value = props['data-value'] || ''
  if (!ctx) return <>{props['data-raw']}</>
  const item = ctx.unc.get(props['data-id'] || '')
  if (!item) return <>{value}</>
  const reviewBy = formatDay(item.reviewBy, locale)
  const cited = (item.sources || []).flatMap((x) => resolveCite([String(x)], ctx)).map((s) => sourceNumber(s, ctx)).filter((n): n is number => n != null)
  return (
    <Disclosure
      panelLabel={t('message.unc.kind')}
      trigger={(p) => (
        <button {...p} type="button" data-unc-mark className="unc-mark" aria-label={t('message.unc.markAria', { value, level: levelWord(t, item.confidence) })}>
          {value}
        </button>
      )}
    >
      <span className="src-pop-kind src-pop-kind--warn">
        <Icon.Gauge size={13} />
        {t('message.unc.kind')}
      </span>
      <span className="src-pop-title">{item.label}</span>
      <span className="src-pop-via">{item.reason}</span>
      <span className="src-pop-meta">
        <span className="src-pop-row">
          <span className="src-pop-k">{t('message.unc.confidence')}</span>
          <span>{t(item.confidence === 'low' ? 'message.unc.low' : 'message.unc.medium')}</span>
        </span>
        {reviewBy && (
          <span className="src-pop-row">
            <span className="src-pop-k">{t('message.unc.reviewBy')}</span>
            <span>{reviewBy}</span>
          </span>
        )}
        {cited.length > 0 && (
          <span className="src-pop-row">
            <span className="src-pop-k">{t('message.unc.sources')}</span>
            <span>{cited.join(', ')}</span>
          </span>
        )}
      </span>
    </Disclosure>
  )
}
