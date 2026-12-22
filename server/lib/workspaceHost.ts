// The workspace origin from DATABRICKS_HOST ('' when unset; a bare host gets https://). The one derivation every workspace call is built on:
// it replaces the identical copies that lived in authz, llm, serving, warehouse, imageStore, db/pool, lakebaseProject, chat/vectorSearch,
// chat/transcribe, chat/tools/common, mcp/externalMcp and genie. Stricter origin parsers (audit, citations, offlineGrant, mcpCredentials) stay
// where they are: they normalise differently on purpose.
export function databricksHost(env: Record<string, string | undefined> = process.env): string {
  let h = env.DATABRICKS_HOST || ''
  if (h && !h.startsWith('http')) h = `https://${h}`
  return h
}
