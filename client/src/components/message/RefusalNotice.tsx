// versioning-v4: the live notice of a chat edit the server refused (artifact_edit_refused): the artifact was not changed, and no copy was made. It shows under the
// answer while the turn streams; the `blocks` event brings the stored content, which carries the same sentence as text, and then this element is gone, so the notice
// is never rendered twice. Theme tokens only.
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { refusalNotice } from '../studio/versionsLogic.ts'
import type { EditRefusal } from '../studio/versionsLogic.ts'

export default function RefusalNotices({ refusals }: { refusals: EditRefusal[] | undefined }) {
  const t = useT()
  if (!refusals?.length) return null
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      {refusals.map((r) => {
        const n = refusalNotice(r)
        const vars = 'phaseKey' in n.vars ? { phase: t(n.vars.phaseKey as string) } : n.vars
        return (
          <div key={`${r.artifactKind}:${r.artifactId}`} role="status" data-edit-refused={r.reason} className="flex items-start gap-2 rounded-card border border-border bg-warning-soft px-3 py-2 text-label text-fg">
            <Icon.AlertTriangle size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden />
            <span>
              {t(n.key, vars)}
              {r.reason === 'busy' && <span className="block text-caption text-muted">{t('versions.refused.regenerate')}</span>}
            </span>
          </div>
        )
      })}
    </div>
  )
}
