// UC skills on a turn (SK2): which released skills may take part, and the pinned text of the ones that did.
//
//   resolveUcSkills  BEFORE routing. Reads the live releases with the caller's modes (one transaction), keeps the ones whose mode lets
//                    them in (auto: always a candidate; manual: only when the user picked it on this turn; off: never, even picked),
//                    then asks canUse with the CALLER's token and drops every skill that is not a clear yes. What it returns has no
//                    text: a skill the caller cannot read never reaches the router or the prompt.
//   hydrateUcSkills  AFTER routing. Loads the pinned body of what routing selected (one transaction) and the record persisted on the
//                    answer ({ id, name, title, sha256 }). A release withdrawn in between is dropped.
//
// Ids are `uc:<release id>`: they cannot collide with the authored skills' numeric ids, and it is what the "/" menu sends.
import { getLiveReleaseBodies, loadUcSkillContext } from '../../../db/ucSkills.ts'
import { ucAccess } from './access.ts'
import type { AccessChecker } from './access.ts'

export const ucSkillId = (releaseId: number): string => `uc:${releaseId}`

/** The router's skill shape (server/domains/skills/skills.ts), plus what the badge needs. */
export interface UcRouted {
  id: string
  scope: 'uc'
  name: string
  title: string
  description: string
  enabled: true
  triggers: string[]
  body?: string
  uc: true
}
export interface UcUsed {
  id: number
  name: string
  title: string
  sha256: string
}

export async function resolveUcSkills(
  req: { email: string; token: string },
  sessionId: string | number | null,
  forced: (string | number)[] | null | undefined,
  deps: { checker?: AccessChecker } = {}
): Promise<UcRouted[]> {
  const rels = await loadUcSkillContext(req.email, req.token, sessionId)
  if (!rels.length) return []
  const picked = new Set((forced || []).map(String))
  const candidates = rels.filter((r) => r.effective === 'auto' || (r.effective === 'manual' && picked.has(ucSkillId(r.id))))
  if (!candidates.length) return []
  const checker = deps.checker || ucAccess()
  const ok = await Promise.all(candidates.map((r) => checker.canUse(req.email, req.token, { id: r.id, source: r.source, skillName: r.skillName }).catch(() => false)))
  return candidates
    .filter((_, i) => ok[i])
    .map((r) => ({
      id: ucSkillId(r.id),
      scope: 'uc' as const,
      name: r.name,
      title: r.title,
      description: r.description,
      enabled: true as const,
      // the author's own short name is what a user types or writes in the request
      triggers: [r.skillName, r.skillName.replace(/[-_]/g, ' ')],
      uc: true as const,
    }))
}

export async function hydrateUcSkills<T extends { id: string | number; scope?: string; body?: string }>(
  req: { email: string; token: string },
  skills: T[]
): Promise<{ skills: T[]; used: UcUsed[] }> {
  const ucIds = skills.filter((s) => s.scope === 'uc').map((s) => Number(String(s.id).slice(3)))
  if (!ucIds.length) return { skills, used: [] }
  const bodies = await getLiveReleaseBodies(req.email, req.token, ucIds)
  const used: UcUsed[] = []
  const out: T[] = []
  for (const s of skills) {
    if (s.scope !== 'uc') {
      out.push(s)
      continue
    }
    const id = Number(String(s.id).slice(3))
    const b = bodies.get(id)
    if (!b) continue
    out.push({ ...s, body: b.body })
    used.push({ id, name: b.name, title: b.title, sha256: b.sha256 })
  }
  return { skills: out, used }
}
