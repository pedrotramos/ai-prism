// What the signed-in user sees of the released UC skills (SK2): GET /api/skills -> uc[].
// Access comes from canUse (the Files API with the user's own token). A denied skill is listed so the user can ask for access
// ("no access in Unity Catalog"), but without its description; no entry ever carries the text.
import { loadUcSkillContext } from '../../../db/ucSkills.ts'
import { ucAccess } from './access.ts'
import type { Access, AccessChecker } from './access.ts'
import type { SkillMode } from './modes.ts'

export interface UcSkillEntry {
  id: number
  skillName: string
  title: string
  description?: string
  access: Access
  /** the user's default */
  mode: SkillMode
  /** this chat's override */
  sessionMode: SkillMode | null
  /** what applies now */
  effective: SkillMode
  /** the author capped it at manual (disable-model-invocation) */
  capped: boolean
  /** the source changed after the pinned version; the pin is still what runs */
  changed: boolean
}

export async function listUcSkillsForUser(
  who: { email: string; token: string },
  deps: { checker?: AccessChecker; sessionId?: string | number | null } = {}
): Promise<UcSkillEntry[]> {
  const rels = await loadUcSkillContext(who.email, who.token, deps.sessionId ?? null)
  if (!rels.length) return []
  const checker = deps.checker || ucAccess()
  const access = await Promise.all(rels.map((r) => checker.check(who.email, who.token, { id: r.id, source: r.source, skillName: r.skillName }).catch((): Access => 'unknown')))
  return rels.map((r, i) => {
    const capped = r.disableModelInvocation
    const mode: SkillMode = r.storedMode === 'auto' && capped ? 'manual' : r.storedMode ?? 'manual'
    return {
      id: r.id,
      skillName: r.skillName,
      title: r.title,
      ...(access[i] === 'denied' ? {} : { description: r.description }),
      access: access[i]!,
      mode,
      sessionMode: r.sessionMode,
      effective: r.effective,
      capped,
      changed: r.status === 'changed',
    }
  })
}
