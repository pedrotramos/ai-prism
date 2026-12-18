import { useT } from '../../lib/i18n.tsx'
import type { HubSource } from './agentsHubLogic.ts'

/** The source of an agent in words (never color alone): the only thing that tells the three kinds apart in the Agents tab. */
export function SourceBadge({ source }: { source: HubSource }) {
  const t = useT()
  return <span className="shrink-0 inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">{t(`agentsHub.source.${source}`)}</span>
}
