import { askGenieSeeded } from '../../genie/genieSeed.ts'
import type { McpToolClass } from '../../mcp/mcpToolClass.ts'
import type { UrlProvenance } from '../../web/web.ts'
import type { AgentRegistry } from '../../agents/agents/sources.ts'
import type { AgentKey } from '../../../../shared/agents.ts'

// Tool args, refs and gateway/MCP payloads are model- or client-supplied JSON read defensively.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped JSON from the model/client
export type Json = any

export interface ToolResolver {
  kind: string
  toolName?: string
  ref?: Json
  label?: string
  mcpToolName?: string
  url?: string
  connectionName?: string
  error?: string
  action?: string
  artifact?: string
  // propose_schedule: the browser zone of the turn, the proposal's default
  tz?: string
  // propose_schedule: what the question used and what a scheduled run cannot use (shared/schedulesOffline.ts proposalOffline)
  tools?: string[]
  offline?: { interactiveOnly?: string[] }
  // MCP Apps: the UI resource this tool declared (set only when the feature was on for the turn)
  ui?: { resourceUri: string } | null
  // C-06: read | write, decided on the server (annotations + the admin's override, fail closed). Absent on an external MCP tool = write.
  toolClass?: McpToolClass
  // agent graphs (shared/agentGraph.ts isOutwardSend): true only for a `read` tool
  readOnly?: boolean
  // agents (T5): the catalog key an `agent` tool calls, and the registry it was resolved through
  key?: AgentKey
  registry?: AgentRegistry
}

export interface ToolCtx {
  email?: string
  sessionId?: string
  model?: string
  lang?: string
  imageModel?: string
  baseImages?: unknown
  signal?: AbortSignal
  onProgress?: (p: Json) => void
  send?: (event: unknown) => void
  artifacts?: Json
  // versioning-v2: the turn's artifact lease registry (server/domains/chat/turnLeases.ts); only the artifact tools read it
  leases?: Json
  toolCallId?: unknown
  // MCP Apps: how many Apps this turn captured so far (the turn owns it); absent = never capture
  uiCapture?: { count: number }
  // md-exfil T6: the URLs web_fetch may open (user turns + web_search/web_fetch results); absent = none
  urlProvenance?: UrlProvenance
  // agents (T5): when the turn started (epoch ms): an agent run may not outlive the turn
  turnStartedAt?: number
  // tests only: the context-seed dependencies (thread, claim, auxiliary model) of askGenieSeeded; production passes none
  seedDeps?: Parameters<typeof askGenieSeeded>[0]['seedDeps']
}

export interface McpGuideServer {
  name: string
  label: string
  error?: string
  purpose?: string
  instructions?: string
  prefix?: string
  toolNames?: string[]
}

export interface ToolDef {
  type: string
  function: { name: string; description?: string; parameters?: unknown }
}

export interface BuildToolOpts {
  includePython?: boolean
  includeImage?: boolean
  webSearch?: { registered?: boolean; shadowedServices?: Set<string> } | null
  toolPolicy?: Record<string, boolean | undefined>
  hiddenMcp?: Set<string>
  mcpInfo?: Map<string, Json>
  suppressDataTools?: boolean
  artifacts?: Json
  // propose_schedule (sched-t6): offered only when the turn asks for a recurring task (caps.schedule), SCHEDULES_ENABLED=1 and the org has not turned `schedules` off;
  // `tz` is the browser zone the turn carried (the proposal's default)
  schedule?: { tz?: string; tools?: string[]; offline?: { interactiveOnly?: string[] } } | null
  mcpAdmission?: (name: string) => { ok?: boolean; credentialClass?: string } | null | undefined
  // MCP Apps on for this turn; undefined = read the admin setting (only when an MCP service is in play)
  mcpApps?: boolean
  // agents (T5): the registry the `agent` refs resolve through (default: the process one) and the language of the call's own texts
  agents?: AgentRegistry
  agentLang?: 'pt' | 'en' | 'es'
  // C-01: resolves a client UC ref against the catalog (default: resolveUcFunctionRef); null = unknown, the ref is dropped
  ucResolve?: (token: string, ref: Json) => Promise<Json | null>
}

export interface ImageDeps {
  generateImage: (token: string, model: string, input: { prompt?: string; baseImages?: unknown[]; signal?: AbortSignal }) => Promise<{ dataUrls: string[]; usage: Json }>
  putImageDataUrl: (token: string, relPath: string, dataUrl: string) => Promise<{ volumePath: string; contentType: string }>
  deleteImageFile: (token: string, volumePath: string) => Promise<unknown>
}
