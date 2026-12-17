// "Meus agendamentos" when schedules cannot run (sched-k4 D3): ONE card per state. A person sees the hover ("not set up by your administrator"); an administrator, when the
// reason is that the account setup is missing, sees the setup note INSTEAD of the hover (the two used to render together and contradict each other). The sentence that the
// users' schedules were not paused is only for an administrator who HAS schedules: with none, it promises something that does not exist.

export interface OffCardInput {
  kind: string
  isAdmin: boolean
  /** the signed-in user has at least one schedule */
  hasSchedules: boolean
}

const OFF_KINDS: ReadonlySet<string> = new Set(['feature_off', 'admin_off', 'not_configured'])

/** The i18n keys of the one card, in order; null when the state is not an "off" state. */
export function offCardKeys({ kind, isAdmin, hasSchedules }: OffCardInput): string[] | null {
  if (!OFF_KINDS.has(kind)) return null
  if (kind === 'not_configured' && isAdmin) return hasSchedules ? ['schedules.grant.adminNote', 'schedules.grant.adminNotePaused'] : ['schedules.grant.adminNote']
  return ['schedules.off.hover']
}
