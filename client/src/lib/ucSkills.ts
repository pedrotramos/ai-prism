// The released Unity Catalog skills as the client reads them (GET /api/skills -> uc[], SK2). Pure helpers: which skills the "/" menu may
// offer, how a chat's override changes what applies, and which modes a control may offer.
export type UcMode = 'auto' | 'manual' | 'off'
export type UcAccess = 'ok' | 'denied' | 'unknown'

export interface UcSkillEntry {
  id: number
  skillName: string
  title: string
  /** absent for a skill the caller cannot read */
  description?: string
  access: UcAccess
  /** the user's default */
  mode: UcMode
  /** this chat's override */
  sessionMode: UcMode | null
  /** what applies now (chat, then user, then manual; capped at manual) */
  effective: UcMode
  /** the author allows manual use only (disable-model-invocation) */
  capped: boolean
  /** the source changed after the pinned version; the pinned version still runs */
  changed: boolean
}

export const UC_MODES: readonly UcMode[] = ['auto', 'manual', 'off']

/** A skill the composer's "/" menu and the pinned-skill chips understand: `uc:<release id>` is what the server's turn routes accept. */
export interface UcSlashSkill {
  id: string
  name: string
  title: string
  enabled: true
  uc: true
}

/** The skills the menu may list: readable by the caller (a clear yes) and not switched off. A denied or unknown skill never appears. */
export function slashSkillsFrom(list: readonly UcSkillEntry[]): UcSlashSkill[] {
  return list
    .filter((s) => s.access === 'ok' && s.effective !== 'off')
    .map((s) => ({ id: `uc:${s.id}`, name: s.skillName, title: s.title, enabled: true as const, uc: true as const }))
}

/** Applies a chat's override map ({ "<release id>": mode }) to the list; the author's cap still lowers auto to manual. */
export function applySessionModes(list: readonly UcSkillEntry[], modes: Record<string, UcMode> | null | undefined): UcSkillEntry[] {
  return list.map((s) => {
    const sessionMode = (modes && modes[String(s.id)]) || null
    const wanted = sessionMode ?? s.mode
    return { ...s, sessionMode, effective: wanted === 'auto' && s.capped ? 'manual' : wanted }
  })
}

/** The modes a control may offer for a skill: a capped one never offers auto. */
export function allowedModes(s: Pick<UcSkillEntry, 'capped'>): UcMode[] {
  return s.capped ? ['manual', 'off'] : ['auto', 'manual', 'off']
}
