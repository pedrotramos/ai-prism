import { useT } from '../../lib/i18n.tsx'
import type { TFn } from '../../lib/tFn.ts'
import { skipLabel } from '../../lib/folderBundle.ts'

// The files of a ZIP or folder that were not read, each with the reason in words. Shared by the composer's confirm line, the
// message chip's popover and the project files panel, so the same reason reads the same everywhere (attach.skip.<reason>).
// The server caps its list at 50; `total` says how many there were when the list is shorter than that.

interface SkippedListProps {
  items: { path: string; reason: string }[]
  total?: number
  className?: string
}

export default function SkippedList({ items, total, className = '' }: SkippedListProps) {
  const t: TFn = useT()
  const more = (total ?? items.length) - items.length
  return (
    <ul className={`max-h-48 overflow-y-auto text-caption ${className}`}>
      {items.map((s, i) => (
        <li key={`${s.path}:${i}`} className="flex flex-col py-0.5 border-b border-border-soft last:border-0">
          {/* the path is the user's own file name: text only, truncated, the full name on hover */}
          <span className="truncate font-medium text-fg" dir="auto" title={s.path}>
            {s.path}
          </span>
          <span className="text-muted">{skipLabel(t, s.path, s.reason)}</span>
        </li>
      ))}
      {more > 0 && <li className="py-0.5 text-muted">{t('attach.bundle.more', { n: more })}</li>}
    </ul>
  )
}
