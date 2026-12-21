// The app-wide default web search engine (P6, D80=A). `native` is the built-in `web_search` tool and its chain (managed gateway
// search, then the deployment's own keyed backends); any other value is the three-part name of a registered external MCP service
// that the same composer toggle then uses. The admin setting is read at most every 15 s per process and a failed read is `native`.
// The env kill-switch and WEB_SEARCH_BACKEND=off keep winning: the engine only chooses WHICH backend answers.
import { readWebSearchEngine } from '../../db/webSearchEngine.ts'

export const NATIVE_ENGINE = 'native'
const TTL_MS = 15_000
type Env = Record<string, string | undefined>

/** The environment the web search plan is resolved from, for the selected engine. Pure. */
export function engineEnv(engine: string, env: Env = process.env): Env {
  if (!engine || engine === NATIVE_ENGINE) return env
  if (String(env.WEB_SEARCH_BACKEND ?? '').trim().toLowerCase() === 'off') return env
  return { ...env, WEB_SEARCH_BACKEND: 'external-mcp', WEB_SEARCH_MCP_SERVICE: engine, WEB_SEARCH_MCP_TOOL: '' }
}

export interface WebSearchEngineDeps {
  read: (email: string, token: string | null) => Promise<string>
  now?: () => number
  ttlMs?: number
}

export function createWebSearchEngine({ read, now = Date.now, ttlMs = TTL_MS }: WebSearchEngineDeps) {
  let cache: { value: string; ts: number } | null = null
  let gen = 0 // bumped by invalidate(): a read that started before it never writes the cache
  return {
    async current(email: string, token: string | null): Promise<string> {
      if (cache && now() - cache.ts < ttlMs) return cache.value
      const myGen = gen
      try {
        const value = (await read(email, token)) || NATIVE_ENGINE
        if (myGen === gen) cache = { value, ts: now() }
        return value
      } catch {
        return cache?.value || NATIVE_ENGINE
      }
    },
    /** The env a turn / status call resolves its plan from. */
    async env(email: string, token: string | null, base: Env = process.env): Promise<Env> {
      return engineEnv(await this.current(email, token), base)
    },
    invalidate(): void {
      gen++
      cache = null
    },
  }
}

export const webSearchEngine = createWebSearchEngine({ read: readWebSearchEngine })
