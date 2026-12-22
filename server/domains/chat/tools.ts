// Tool calling, Databricks-native: tools are either Unity Catalog Functions or
// Genie Spaces, both invoked with the signed-in user's own OAuth token — same
// on-behalf-of pattern already used for Lakebase and the AI Gateway. This
// means tool execution is governed by the user's real permissions (no bespoke
// sandbox to build or trust), and "add a new tool" simply means "let the user
// attach something they can already access".
//
// The one built-in tool (Python) is a UC Python function this module
// provisions lazily (CREATE OR REPLACE, idempotent) in a configurable
// catalog/schema. UC Python functions run in Databricks' own governed,
// network/filesystem-isolated serverless sandbox, so no extra sandboxing is
export { GENIE_ONE_TOOL_FN_NAME, PYTHON_TOOL_FN_NAME, IMAGE_TOOL_FN_NAME, WEB_SEARCH_TOOL_FN_NAME, WEB_FETCH_TOOL_FN_NAME } from './tools/common.ts'
export { ensureBuiltinPythonTool } from './tools/builtinDefs.ts'
export { searchUcFunctions, resolveUcFunctionRef, resolveUcFunctionRefCached, quoteIdent, canonicalRefKind } from './tools/ucFunctions.ts'
export { TOOL_GROUP_KEYS, buildToolDefs } from './tools/build.ts'
export { invokeTool, McpCallUncertain, generateImageStaged } from './tools/invoke.ts'
export { SOURCE_TOOL_KINDS, explorerUrlFor, genieAssetSeeds, genieOneSeeds, genieSpaceSeeds, vectorSourceSeeds, webFetchSourceSeeds, ucFunctionSourceSeeds, mcpSourceSeeds } from './tools/sources.ts'
