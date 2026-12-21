import { useT } from '../lib/i18n.tsx'

// Divider in the thread where the conversation was compacted (server/domains/chat/compaction.ts).
// The messages above it stay visible; the model replays them only as the summary
// that this marker stands for.
interface CompactionDividerProps {
  compaction?: { auto?: boolean } | null
}

export default function CompactionDivider({ compaction }: CompactionDividerProps) {
  const t = useT()
  const label = compaction?.auto ? t('compaction.dividerAuto') : t('compaction.divider')
  return (
    <div role="separator" aria-label={label} className="flex items-center gap-3 py-2 text-caption text-faint">
      <span className="h-px flex-1 bg-border-soft" aria-hidden="true" />
      <span className="shrink-0">{label}</span>
      <span className="h-px flex-1 bg-border-soft" aria-hidden="true" />
    </div>
  )
}
