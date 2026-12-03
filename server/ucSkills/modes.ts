// The three modes of a released Unity Catalog skill (SK2) and how they combine.
//   auto    the router may apply it (name and description compete with the other skills)
//   manual  listed under "/" and applied only when the user picks it
//   off     hidden: never applied, never listed
// A skill nobody configured reads as manual: it is discoverable and nothing steers the model until the user chooses. The chat's
// override wins over the user's default. A skill whose frontmatter says `disable-model-invocation: true` is capped at manual: no
// user, chat or admin can make the model apply it on its own.
export type SkillMode = 'auto' | 'manual' | 'off'
export const SKILL_MODES: readonly SkillMode[] = Object.freeze(['auto', 'manual', 'off'] as SkillMode[])
export const DEFAULT_MODE: SkillMode = 'manual'
export const SKILL_MODES_MAX = 200

export const isSkillMode = (v: unknown): v is SkillMode => typeof v === 'string' && (SKILL_MODES as readonly string[]).includes(v)

export function effectiveMode(rel: { disableModelInvocation: boolean }, pref: SkillMode | null | undefined, session: SkillMode | null | undefined): SkillMode {
  const m = session ?? pref ?? DEFAULT_MODE
  return m === 'auto' && rel.disableModelInvocation ? 'manual' : m
}

/** The body of PATCH /api/sessions/:id { skillModes }: { "<release id>": mode }. null when it is anything else. */
export function parseSkillModes(input: unknown): Record<string, SkillMode> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const entries = Object.entries(input as Record<string, unknown>)
  if (entries.length > SKILL_MODES_MAX) return null
  const out: Record<string, SkillMode> = Object.create(null)
  for (const [k, v] of entries) {
    if (!/^[1-9]\d{0,14}$/.test(k) || !isSkillMode(v)) return null
    out[k] = v
  }
  return { ...out }
}
