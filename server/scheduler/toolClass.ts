// The data class of every tool (v2-scope runner-t4, design D.2). An unattended run as the app may use `none` and `public_web` tools and nothing else:
// `company_data` reads what the USER may read (Genie, Vector Search, UC, managed MCP) and `personal_credential` uses a credential that is the user's.
// FAIL CLOSED: a tool or resolver kind that is not in the tables below is `company_data`.
//
// Two vocabularies, one rule:
//   - the resolver KIND the turn engine registers in server/tools.ts (`resolvers.set(name, { kind })`) and invokeTool receives: the runtime guard
//     (assertCompanyDataAllowed in server/runIdentity.ts) classes by it, below admission, so a tool injected after admission is still refused;
//   - the AgentToolRef a schedule stores (`web_search`, `genie_one`, `artifact:deck`, `mcp:<service>`): needsUserIdentity classes by it, at create and edit.
// A source scan (toolClass.test.ts) fails when server/tools.ts registers a resolver kind that has no row here.
export type ToolClass = 'none' | 'public_web' | 'company_data' | 'personal_credential'

/** resolver kind → class. `artifact` is ARTIFACT_TOOL_KIND (server/artifactTools.ts). */
export const RESOLVER_KIND_CLASS: Readonly<Record<string, ToolClass>> = Object.freeze({
  'image-gen': 'none',
  artifact: 'none',
  'web-search': 'public_web',
  'web-fetch': 'public_web',
  genie: 'company_data',
  'genie-one': 'company_data',
  'vector-search': 'company_data',
  uc: 'company_data',
  python: 'company_data', // runs as a UC function with the caller's token
  'mcp-external': 'company_data',
  'mcp-external-error': 'company_data',
})

export function classOfResolverKind(kind: unknown): ToolClass {
  return typeof kind === 'string' && Object.hasOwn(RESOLVER_KIND_CLASS, kind) ? (RESOLVER_KIND_CLASS[kind] as ToolClass) : 'company_data'
}

const REF_CLASS: Readonly<Record<string, ToolClass>> = Object.freeze({
  web_search: 'public_web',
  generate_image: 'none',
  'artifact:deck': 'none',
  'artifact:spreadsheet': 'none',
  'artifact:document': 'none',
  genie_one: 'company_data',
})

export type McpCatalogView = ReadonlyMap<string, { credentialClass: string | null }> | null | undefined

/**
 * The class of a stored AgentToolRef. An MCP service is `company_data` when it is a managed Databricks service (the caller's own Databricks identity) and
 * `personal_credential` when it carries a per-user or shared credential; one that is not in the catalog (or no catalog at all) fails closed to `company_data`.
 */
export function classOfToolRef(ref: string, catalog?: McpCatalogView): ToolClass {
  if (Object.hasOwn(REF_CLASS, ref)) return REF_CLASS[ref] as ToolClass
  if (typeof ref === 'string' && ref.startsWith('mcp:') && ref.length > 4) {
    const entry = catalog?.get(ref.slice(4))
    if (!entry) return 'company_data'
    return entry.credentialClass === 'databricks' ? 'company_data' : 'personal_credential'
  }
  return 'company_data'
}

/** A schedule needs the user's identity when any tool is not `none`/`public_web`. Computed by the server on create and edit, never taken from a client. */
export function needsUserIdentity(tools: readonly string[], catalog?: McpCatalogView): boolean {
  return (tools ?? []).some((t) => {
    const c = classOfToolRef(t, catalog)
    return c !== 'none' && c !== 'public_web'
  })
}

/** Whether a tool may run on a stored grant with nobody present. False for every tool until T9 proves it per tool (P2-Q2). */
export function offlineCapable(_ref: string): boolean {
  return false
}
