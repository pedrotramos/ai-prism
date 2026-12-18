import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { useAssistantName } from '../../lib/branding.tsx'
import { OFFLINE_GAP_TOOLS } from '../../lib/scheduleGrant.ts'

// The notice at the top of a scheduled run's chat (sched-g-t5, design-schedules-jobs.md §15.19.1): a tool that only works with the user in the app was withheld from this
// run, so the answer was written without it. The run is still "succeeded"; this only says why. The block is the server's `{ type: 'schedule-run-notice', tools: [...] }`;
// a name outside the fixed set renders nothing (it is never shown as text).
export default function ScheduleRunNotice({ block }: { block: { tools?: unknown } }) {
  const { t } = useI18n()
  const app = useAssistantName()
  const list = Array.isArray(block?.tools) ? block.tools : []
  const tools = OFFLINE_GAP_TOOLS.filter((x) => list.includes(x))
  if (!tools.length) return null
  return (
    <div data-testid="schedule-run-notice" role="note" className="rounded-control border border-border bg-raised px-3 py-2 my-2 text-label text-muted space-y-1">
      {tools.map((x) => (
        <p key={x} className="inline-flex items-start gap-1.5">
          <Icon.Clock size={14} className="shrink-0 mt-0.5" />
          <span>{t('schedules.runNotice.unavailable', { tool: t(`schedules.tool.${x}`), app })}</span>
        </p>
      ))}
    </div>
  )
}
