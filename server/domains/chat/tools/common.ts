

function host() {
  let h = process.env.DATABRICKS_HOST || ''
  if (h && !h.startsWith('http')) h = `https://${h}`
  return h
}

// Fixed pseudo space id so Genie One's own conversation continuity reuses
// the existing per-session Genie conversation table (space_id is a free-form
// key) without a schema change — Genie One has no real spaceId of its own.
export const GENIE_ONE_SPACE_ID = '__genie_one__'

export const GENIE_ONE_TOOL_FN_NAME = 'ask_genie_one'

function catalog() {
  // default to the dedicated AI Prism catalog so the built-in Python UDF lives
  // alongside the image volume (all AI Prism assets in one place)
  return process.env.TOOLS_CATALOG || 'ai_prism'
}

function schema() {
  return process.env.TOOLS_SCHEMA || 'default'
}

export function pythonFqName() {
  return `${catalog()}.${schema()}.ai_prism_python_exec`
}

export const PYTHON_TOOL_FN_NAME = 'execute_python'

export const IMAGE_TOOL_FN_NAME = 'generate_image'

export const WEB_SEARCH_TOOL_FN_NAME = 'web_search'

export const WEB_FETCH_TOOL_FN_NAME = 'web_fetch'

// Web grounding has a stable model-facing contract (`web_search` + `web_fetch`)
// whatever backend answers (server/domains/web/webSearch: managed MCP → designated external
// MCP → keyed APIs). Page retrieval is always native (web.js) so a search
// snippet can never be mistaken for the source's actual contents. Whether the
// pair is registered on a turn is decided ONCE per turn by webSearchForTurn
// (kill-switch WEB_SEARCH_DISABLED, policy, model, availability) and passed in
// as opts.webSearch — this module reads no environment variable for it.
