import { useEffect, useId, useState } from 'react'
import * as Icon from '../Icons.tsx'
import Markdown from '../message/Markdown.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { shortMessageDate } from '../../lib/date.ts'
import { ghostBtn, primaryBtn } from '../projects/ui.tsx'
import { ShareApiError, shareApi } from './shareApi.ts'
import type { ReceivedShare } from './shareApi.ts'
import { shareErrorKey } from './shareLogic.ts'
import SharedVersionsView from './SharedVersionsView.tsx'

// A received snapshot (design section 2): read only, frozen as it was shared. "Make my copy" forks it into something the reader owns.
// EVERY failure to open a share (missing, expired, revoked, not a recipient, a server error) is the same generic page: it never says which.
interface Props {
  token: string
  onBack: () => void
  onOpenChat: (sessionId: string) => void
  onOpenArtifacts: () => void
  /** a live artifact shared with the caller: open it in its studio */
  onOpenArtifact: (a: { kind: string; id: string }) => void
  onMenu: () => void
}

type State = { kind: 'loading' } | { kind: 'missing' } | { kind: 'live'; share: ReceivedShare } | { kind: 'ready'; share: ReceivedShare } | { kind: 'versions'; share: ReceivedShare }

const who = (email: string | null | undefined) => (email ? email.split('@')[0] || email : '')
// the placeholders a message carries for blocks and tool calls: the frozen view shows the words around them
const strip = (s: string) => s.replace(/\{\{(?:block|toolcall):[^}]*\}\}/g, '')

export default function SharedView({ token, onBack, onOpenChat, onOpenArtifacts, onOpenArtifact, onMenu }: Props) {
  const { t, locale } = useI18n()
  const titleId = useId()
  const [state, setState] = useState<State>({ kind: 'loading' })
  const [copying, setCopying] = useState(false)
  const [copyError, setCopyError] = useState<ShareApiError | null>(null)

  useEffect(() => {
    let cancelled = false
    setState({ kind: 'loading' })
    shareApi.read(token).then(
      (share) => {
        if (cancelled) return
        // SH8: a live chat opens as the chat itself (the recipient reads it through the database policies); a live artifact has its own page
        if (share.mode === 'live' && share.sessionId) return void onOpenChat(String(share.sessionId))
        // versioning-v5: a share of chosen versions lists them (no snapshot); the reader sees those versions only
        if (share.access === 'versions' && Array.isArray(share.versions)) return void setState({ kind: 'versions', share })
        setState(share.mode === 'live' && share.artifact ? { kind: 'live', share } : share.snapshot ? { kind: 'ready', share } : { kind: 'missing' })
      },
      () => !cancelled && setState({ kind: 'missing' })
    )
    return () => {
      cancelled = true
    }
  }, [token])

  const makeCopy = async () => {
    setCopying(true)
    setCopyError(null)
    try {
      const out = await shareApi.fork(token)
      if (out.sessionId) onOpenChat(String(out.sessionId))
      else onOpenArtifacts()
    } catch (e) {
      setCopyError(e as ShareApiError)
    } finally {
      setCopying(false)
    }
  }

  const header = (
    <header className="shrink-0 min-h-14 flex items-center gap-2 px-2 md:px-5 border-b border-[var(--border)]">
      <button type="button" onClick={onMenu} className="md:hidden grid place-items-center min-w-11 min-h-11 rounded-control text-[var(--muted)] hover:bg-[var(--surface-3)]" aria-label={t('shell.openMenu')} title={t('shell.openMenu')}>
        <Icon.Menu size={20} />
      </button>
      <button type="button" onClick={onBack} className={`${ghostBtn} border-transparent bg-transparent`}>
        <Icon.ChevronLeft size={16} /> {t('share.shared.back')}
      </button>
    </header>
  )

  if (state.kind === 'loading')
    return (
      <main aria-labelledby={titleId} className="flex-1 min-w-0 flex flex-col overflow-y-auto">
        {header}
        <p id={titleId} role="status" className="px-4 md:px-8 py-8 text-body text-[var(--muted)]">{t('share.shared.loading')}</p>
      </main>
    )
  if (state.kind === 'live') {
    const art = state.share.artifact!
    return (
      <main aria-labelledby={titleId} className="flex-1 min-w-0 flex flex-col overflow-y-auto">
        {header}
        <div className="w-full max-w-xl mx-auto px-4 md:px-8 py-12 space-y-3 text-center">
          <h1 id={titleId} tabIndex={-1} className="text-heading font-bold text-[var(--text)]">{t('share.shared.liveArtifact')}</h1>
          <p className="text-body text-[var(--muted)]">{t('share.shared.liveArtifactBody', { role: t(`share.role.${state.share.myRole ?? 'view'}`) })}</p>
          <button type="button" className={primaryBtn} onClick={() => onOpenArtifact({ kind: art.kind, id: art.id })}>
            {t('share.shared.openLive')}
          </button>
        </div>
      </main>
    )
  }
  if (state.kind === 'versions') return <SharedVersionsView token={token} share={state.share} header={header} onOpenArtifacts={onOpenArtifacts} />
  if (state.kind === 'missing') {
    return (
      <main aria-labelledby={titleId} className="flex-1 min-w-0 flex flex-col overflow-y-auto">
        {header}
        <div className="w-full max-w-xl mx-auto px-4 md:px-8 py-12 space-y-2 text-center">
          <h1 id={titleId} tabIndex={-1} className="text-heading font-bold text-[var(--text)]">{t('share.shared.notFound')}</h1>
          <p className="text-body text-[var(--muted)]">{t('share.shared.notFoundBody')}</p>
        </div>
      </main>
    )
  }

  const { share } = state
  const snap = share.snapshot!
  return (
    <main aria-labelledby={titleId} className="flex-1 min-w-0 flex flex-col overflow-y-auto">
      {header}
      <div className="w-full max-w-3xl mx-auto px-4 md:px-8 py-6 md:py-8 space-y-5">
        <div className="space-y-1">
          <h1 id={titleId} tabIndex={-1} className="text-heading font-bold text-[var(--text)] break-words">{share.title}</h1>
          <p className="text-label text-[var(--muted)]">{share.expiresAt ? t('share.shared.banner', { name: who(share.owner), when: shortMessageDate(share.expiresAt, locale) }) : t('share.shared.bannerNever', { name: who(share.owner) })}</p>
          <p className="text-label text-[var(--muted)]">{t('share.shared.viewOnly')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={primaryBtn} onClick={() => void makeCopy()} disabled={copying}>
            <Icon.Copy size={16} /> {copying ? t('share.shared.copying') : t('share.shared.copy')}
          </button>
        </div>
        {copyError && (
          <p role="alert" className="flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--danger-soft)] px-3 py-2.5 text-body font-semibold text-[var(--text)]">
            <Icon.AlertTriangle size={16} className="shrink-0 mt-0.5 text-[var(--danger)]" /> {t(shareErrorKey(copyError))}
          </p>
        )}

        <ol aria-label={share.title} className="space-y-4">
          {snap.messages.map((m, i) => (
            <li key={i} className={`rounded-card border border-[var(--border)] p-3 space-y-1 ${m.role === 'user' ? 'bg-[var(--surface-2)]' : 'bg-raised'}`}>
              <p className="text-caption font-semibold text-[var(--muted)]">
                {t(m.role === 'user' ? 'share.shared.role.user' : 'share.shared.role.assistant')}
                {m.sentBy ? ` · ${t('share.shared.sentBy', { name: who(m.sentBy) })}` : ''}
              </p>
              <Markdown text={strip(m.content)} streaming={false} />
              {(m.toolCalls ?? []).length > 0 && (
                <p className="flex flex-wrap gap-1.5">
                  {(m.toolCalls ?? []).map((c, j) => (
                    <span key={j} className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">
                      {c.label || c.name}
                    </span>
                  ))}
                </p>
              )}
            </li>
          ))}
        </ol>

        {snap.artifacts.length > 0 && (
          <section aria-labelledby={`${titleId}-art`} className="space-y-3">
            <h2 id={`${titleId}-art`} className="text-body font-semibold text-[var(--text)]">{t('share.shared.artifacts')}</h2>
            <ul className="space-y-3">
              {snap.artifacts.map((a) => (
                <li key={`${a.kind}:${a.id}`} className="rounded-card border border-[var(--border)] bg-raised p-3 space-y-2">
                  <p className="text-body font-semibold text-[var(--text)] break-words">{a.title}</p>
                  {a.kind === 'document' && typeof a.body?.markdown === 'string' ? (
                    <Markdown text={a.body.markdown} streaming={false} />
                  ) : a.kind === 'image' ? (
                    <img src={shareApi.imageUrl(token, a.id)} alt={a.title} loading="lazy" decoding="async" className="max-w-full rounded-control border border-[var(--border)]" />
                  ) : (
                    <p className="text-label text-[var(--muted)]">
                      {a.kind === 'deck' && Array.isArray(a.body?.slides) ? `${t('share.shared.slides', { n: a.body.slides.length })} · ` : ''}
                      {t('share.shared.frozen')}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </main>
  )
}
