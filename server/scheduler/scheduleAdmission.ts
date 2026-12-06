// What a scheduled run may offer the model (v2-scope runner-t4, D49): "schedules may use the tools enabled for the user".
//
// The run's tool set is  snapshot  ∩  the tools the owner has enabled NOW  ∩  the admin's app-wide tool policy. A tool that fell out is DROPPED and noted
// (`tool_dropped` in the logs, `dropped` in the outcome), never a failure: an edit of the owner's connections or an admin switching a group off must not
// disable her schedule. As the app, a tool that needs the user's identity (toolClass.ts) is dropped too, even if everything else allows it: this is
// defence in depth under the claim (a data schedule never reaches this code as the app) and under invokeTool's runtime guard.
// On a visit (identity 'user', the catch-up of T5) the same rules apply but a data tool of the managed Databricks class may stay.
//
// It reuses the vocabulary of server/scheduler/admission.ts (FIXED_TOOL_REFS, the `mcp-external:` prefix), so a ref cannot be admitted here without
// parseTurnToolRefs understanding it.
import { FIXED_TOOL_REFS, TURN_MCP_PREFIX } from './admission.ts'
import { classOfToolRef } from './toolClass.ts'
import type { McpCatalogView } from './toolClass.ts'

export type DropReason = 'tool_not_allowed' | 'owner_disabled' | 'policy_off' | 'needs_user_identity' | 'mcp_not_in_catalog' | 'mcp_class_refused'

export interface ScheduleAdmissionContext {
  /** the org tool policy (app_tool_policy as a map): only an explicit `false` disables a group; a policy that is not an object switches every group off */
  toolPolicy: unknown
  catalog: McpCatalogView
  /** the refs the owner has enabled now; null = no per-user restriction */
  ownerEnabled: ReadonlySet<string> | null
  /** who the run acts as: the app (unattended) or the owner herself (on a visit) */
  identity: 'app_sp' | 'user'
}

export interface ScheduleAdmission {
  turnToolRefs: string[]
  dropped: { tool: string; reason: DropReason }[]
}

const MCP_PREFIX = 'mcp:'
const isFixed = (t: string): t is keyof typeof FIXED_TOOL_REFS => Object.hasOwn(FIXED_TOOL_REFS, t)
const policyOff = (policy: unknown, key: string): boolean => !policy || typeof policy !== 'object' || (policy as Record<string, unknown>)[key] === false

export function admitScheduleTools(snapshot: readonly string[], ctx: ScheduleAdmissionContext): ScheduleAdmission {
  const turnToolRefs: string[] = []
  const dropped: ScheduleAdmission['dropped'] = []
  const drop = (tool: string, reason: DropReason) => dropped.push({ tool, reason })
  for (const tool of snapshot ?? []) {
    const fixed = isFixed(tool)
    const mcp = typeof tool === 'string' && tool.startsWith(MCP_PREFIX) && tool.length > MCP_PREFIX.length
    if (!fixed && !mcp) {
      drop(tool, 'tool_not_allowed')
      continue
    }
    if (ctx.ownerEnabled && !ctx.ownerEnabled.has(tool)) {
      drop(tool, 'owner_disabled')
      continue
    }
    if (fixed) {
      const { turn, group } = FIXED_TOOL_REFS[tool]
      if (group && policyOff(ctx.toolPolicy, group)) drop(tool, 'policy_off')
      else if (ctx.identity === 'app_sp' && needsUser(tool, ctx)) drop(tool, 'needs_user_identity')
      else turnToolRefs.push(turn)
      continue
    }
    const name = tool.slice(MCP_PREFIX.length)
    const entry = ctx.catalog?.get(name)
    if (ctx.identity === 'app_sp' && needsUser(tool, ctx)) drop(tool, 'needs_user_identity')
    else if (!entry) drop(tool, 'mcp_not_in_catalog')
    else if (entry.credentialClass !== 'databricks') drop(tool, 'mcp_class_refused') // only the owner's own Databricks identity is ours to lend
    else if (policyOff(ctx.toolPolicy, 'mcp-external')) drop(tool, 'policy_off')
    else turnToolRefs.push(TURN_MCP_PREFIX + name)
  }
  return { turnToolRefs: [...new Set(turnToolRefs)], dropped }
}

function needsUser(tool: string, ctx: ScheduleAdmissionContext): boolean {
  const c = classOfToolRef(tool, ctx.catalog)
  return c !== 'none' && c !== 'public_web'
}
