// C-06: is an external MCP tool a read or a write? Decided here, on the server, from what the MCP server DECLARES (its tool annotations) and,
// above it, what an admin set for that tool in the MCP catalog. The model's words and a tool result never take part.
//
// Fail closed: a tool is `read` only when it says `readOnlyHint: true` (the boolean, not a string) AND does not say `destructiveHint: true`.
// No annotations, or any other combination, is `write`. An admin override ('read' | 'write') wins over the annotations; anything else in the
// override slot is ignored, never trusted.
export type McpToolClass = 'read' | 'write'
export const MCP_TOOL_CLASSES: readonly McpToolClass[] = Object.freeze(['read', 'write'])

export const isMcpToolClass = (v: unknown): v is McpToolClass => v === 'read' || v === 'write'

export function classifyMcpTool(annotations: unknown, override?: unknown): McpToolClass {
  if (isMcpToolClass(override)) return override
  if (!annotations || typeof annotations !== 'object') return 'write'
  const a = annotations as { readOnlyHint?: unknown; destructiveHint?: unknown }
  return a.readOnlyHint === true && a.destructiveHint !== true ? 'read' : 'write'
}
