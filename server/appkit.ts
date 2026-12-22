// AppKit bootstrap — the one boot path (docs/adr/0001-appkit.md).
//
// Strangler seam: AppKit's server plugin owns the HTTP listener, /health and the
// request-metrics/error middleware; our existing Express app (server/app.ts, buildApp()) is
// mounted as a sub-application through `appkit.server.extend`, so no route is
// rewritten.
//
// Production: app.yaml runs `node server-dist/appkit.mjs`, the bundled copy of
// this file. Dev: `node server/appkit.ts`.
import path from 'node:path'
import { createApp, server } from '@databricks/appkit'
import { listenHost } from './requestIdentity.ts'
import { requestIdHeader } from './middleware/requestId.ts'
import { logger } from './log.ts'
import { APPKIT_BODY_LIMIT } from './middleware/security.ts'
import { aiPrism } from './lifecycle.ts'

import { buildApp } from './app.ts'

const PORT = parseInt(process.env.PORT || '8000', 10)

// Moves a middleware to the front of an Express 4 app's router stack (after
// Express's own query/init layers). AppKit offers no hook that runs before its
// routes; tests/appkit-boot.test.mjs asserts the header on AppKit's /health, so
// an AppKit upgrade that changes this layout fails the boot gate, not silently.
type Layer = { name: string; handle: unknown }
// the slice of an Express 4 app this seam touches; `_router` is not in the public typings
type LooseExpressApp = { use(fn: unknown): unknown; _router?: { stack?: Layer[] } }

export function prependMiddleware(expressApp: LooseExpressApp, fn: unknown) {
  expressApp.use(fn)
  const stack = expressApp._router?.stack
  const i = stack ? stack.findIndex((l) => l.handle === fn) : -1
  if (!stack || i < 0) {
    logger.warn('appkit: could not move the request-id layer ahead of AppKit routes; its own responses lack x-request-id')
    return
  }
  const [layer] = stack.splice(i, 1)
  const at = stack.findIndex((l) => l.name !== 'query' && l.name !== 'expressInit')
  stack.splice(at < 0 ? stack.length : at, 0, layer as Layer)
}

await createApp({
  // Internal AppKit telemetry (usage pings to Databricks) is opt-out; keep it off:
  // it is metadata egress out of the customer's workspace (ADR 0001, decision 7).
  disableInternalTelemetry: true,
  // No lakebase() plugin: server/db.js owns the Postgres pool (one SP role,
  // per-user isolation in SQL); the plugin would only add boot requirements
  // (PGPORT/PGSSLMODE/LAKEBASE_ENDPOINT) and its asUser() means one PG role per
  // user (ADR 0001, Lakebase).
  plugins: [
    server({
      port: PORT,
      // loopback only while the dev identity
      // fallback is on, all interfaces in the Apps runtime
      host: listenHost(),
      // AppKit's express.json defaults to 1mb and runs BEFORE our app's parser,
      // on every route. It has to admit the largest body-limit class (the deck
      // studio's 46 MiB); the per-route limits in middleware/security.ts then
      // apply from Content-Length (chunked JSON gets 411). This value is also
      // the raw-parse memory bound per request under this boot.
      bodyLimit: APPKIT_BODY_LIMIT,
      // `npm run dev` runs with NODE_ENV=development (scripts/dev-env.mjs: AppKit's local OBO identity only exists outside production), and
      // in development AppKit's server plugin would start its own Vite for HMR and fail to find a client folder at the repo root. The UI of a
      // dev run is the separate `vite` process (npm run dev:client), so AppKit gets the built client folder, as in production.
      ...(process.env.NODE_ENV === 'development' ? { staticPath: path.resolve(process.cwd(), 'client/dist') } : {}),
    }),
    // setup/SIGTERM shutdown of every background worker: the one lifecycle owner (server/lifecycle.ts)
    aiPrism(),
  ],
  onPluginsReady(appkit) {
    appkit.server.extend((expressApp) => {
      // AppKit registers its own GET /health (and its body parser) before it
      // runs any extension, so a plain use() here would come after them. Put
      // the request-id header layer at the very front of AppKit's stack: every
      // response, AppKit's included, carries x-request-id (QA W1-3, AC2).
      prependMiddleware(expressApp, requestIdHeader())
      expressApp.use(buildApp())
    })
  },
})
