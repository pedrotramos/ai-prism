import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import type { ChatAccess } from './shareLogic.ts'

// The pieces of a chat shared LIVE (ui-polish-r3 SH8, design section 2 "Live chat, step by step"):
//   LiveChatBar       under the header: the "Live · N" chip (the persistent exposure indicator) and "<name> is answering…"
//   LiveComposerHint  above the composer: the caller's role, and what a question here exposes (the live counterpart of the share-time
//                     disclosure: in live mode the exposure keeps growing)
//   LiveReadOnlyNotice  in place of the composer for a viewer: who to ask for edit permission

/** The chip and who is answering. The live region is always mounted so the announcement is read when it appears. */
export function LiveChatBar({ access, answeringBy }: { access: ChatAccess; answeringBy: string | null }) {
  const t = useT()
  return (
    <div className="shrink-0 flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 md:px-5 py-1.5 min-h-9 border-b border-[var(--border)] bg-[var(--surface-2)] text-label text-[var(--muted)]">
      <span data-live-chip className="inline-flex items-center gap-1.5 rounded-badge bg-[var(--surface-3)] px-2 py-0.5 font-semibold text-[var(--text)]">
        <Icon.Users size={13} className="shrink-0" aria-hidden />
        {access.people > 0 ? t('share.live.chip', { n: access.people }) : t('share.live.chipOpen')}
      </span>
      <span role="status" aria-live="polite" className="sm:ml-auto flex items-center gap-1.5 text-[var(--text)] font-medium min-w-0 empty:hidden">
        {answeringBy && (
          <>
            <span aria-hidden className="shrink-0 w-3 h-3 rounded-full border-2 border-[var(--accent)] border-t-transparent animate-spin" />
            <span className="break-words min-w-0">{t('projects.chat.answering', { name: answeringBy })}</span>
          </>
        )}
      </span>
    </div>
  )
}

/** One line above the composer of someone who may post: their role, and who sees what is queried here. */
export function LiveComposerHint({ access }: { access: ChatAccess }) {
  const t = useT()
  const role = t(`share.role.${access.role ?? 'view'}`)
  return (
    <p data-live-hint className="px-4 pb-1 text-label text-[var(--muted)]">
      {access.people > 0 ? t('share.live.hint', { role, n: access.people }) : t('share.live.hintOpen', { role })}
    </p>
  )
}

/** The composer of a viewer: nothing to type into, and the person to ask. */
export function LiveReadOnlyNotice({ owner }: { owner: string | null }) {
  const t = useT()
  return (
    <div data-live-readonly className="mx-4 my-2 flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-body text-[var(--text)]">
      <Icon.Info size={16} className="shrink-0 mt-0.5 text-[var(--muted)]" aria-hidden />
      <span className="min-w-0 break-words">{t('share.live.readOnly', { name: owner || t('share.role.owner').toLowerCase() })}</span>
    </div>
  )
}
