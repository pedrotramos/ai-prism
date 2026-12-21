// AI Prism HTTP server: builds the Express app, installs the app-level
// middleware, mounts the route modules in order, then the static frontend and
// the final error handler, and listens. Route code lives in server/routes/ and
// server/domains/chat/turn.ts; see "Server module map" in CONTRIBUTING.md.
import express from 'express'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { setUsageSink } from './llm.ts'
import { recordUsage } from './usage.ts'
import { listenHost } from './requestIdentity.ts'
import { installMiddleware, finalErrorHandler } from './middleware/index.ts'
import registerAdminRoutes from './routes/admins.ts'
import registerModelRoutes from './routes/models.ts'
import registerSessionRoutes from './domains/chat/routes/sessions.ts'
import registerToolsSearchRoutes from './domains/chat/routes/toolsSearch.ts'
import registerMcpConnectionRoutes from './domains/mcp/routes/mcpConnections.ts'
import registerMcpCatalogRoutes from './domains/mcp/routes/mcpCatalog.ts'
import registerUcSkillsRoutes from './domains/skills/routes/ucSkills.ts'
import registerUcSkillsUserRoutes from './domains/skills/routes/ucSkillsUser.ts'
import registerPreferencesRoutes from './routes/preferences.ts'
import registerOauthConnectionRoutes from './domains/mcp/routes/oauthConnection.ts'
import registerSchedulesRotateKeyRoutes from './domains/schedules/routes/schedulesRotateKey.ts'
import registerTourRoutes from './routes/tour.ts'
import { registerPinRoutes } from './domains/pins/index.ts'
import registerScheduleRoutes from './domains/schedules/routes/schedules.ts'
import registerScheduleProposalRoutes from './domains/schedules/routes/scheduleProposals.ts'
import registerScheduleGrantRoutes from './domains/schedules/routes/schedulesGrant.ts'
import registerSkillRoutes from './domains/skills/routes/skills.ts'
import registerDeckTemplateRoutes from './routes/deckTemplates.ts'
import registerDeckRoutes from './routes/decks.ts'
import registerImageRoutes from './routes/images.ts'
import registerSpreadsheetRoutes from './routes/spreadsheets.ts'
import registerDocumentRoutes from './routes/documents.ts'
import registerTurnRoutes from './domains/chat/turn.ts'
import registerTurnRunRoutes from './domains/chat/routes/turns.ts'
import registerToolApprovalRoutes from './routes/toolApprovals.ts'
import { drainTurns } from './domains/chat/turnRunner.ts'
import registerMessageRoutes from './domains/chat/routes/messages.ts'
import registerStaticRoutes from './routes/static.ts'
import registerHealthRoutes from './routes/health.ts'
import registerCostRoutes from './domains/costs/routes/costs.ts'
import registerWebSearchRoutes from './domains/web/routes/webSearch.ts'
import registerAdminSettingsRoutes from './routes/admin.ts'
import registerProjectRoutes from './domains/projects/routes/projects.ts'
import registerMemoryRoutes from './domains/memory/routes/memory.ts'
import registerAdminUsageRoutes from './domains/costs/routes/adminUsage.ts'
import registerAgentRoutes from './domains/agents/routes/agents.ts'
import registerAdminAgentRoutes from './domains/agents/routes/adminAgents.ts'
import registerAdminScheduleRoutes from './domains/schedules/routes/adminSchedules.ts'
import registerMcpAppsRoutes from './domains/mcp/routes/mcpApps.ts'
import registerEgressRoutes from './routes/egress.ts'
import registerGeoRoutes from './routes/geo.ts'
import registerModelRoutingRoutes from './routes/modelRouting.ts'
import registerShareRoutes from './domains/artifacts/routes/shares.ts'
import registerArtifactRoutes from './domains/artifacts/routes/artifacts.ts'
import registerArtifactVersionRoutes from './domains/artifacts/routes/artifactVersions.ts'
import registerArtifactThumbnailRoutes from './domains/artifacts/routes/artifactThumbnails.ts'
import registerAdminShareRoutes from './domains/artifacts/routes/adminShares.ts'
import registerAdminObservabilityRoutes from './routes/adminObservability.ts'
import registerGenieExportRoutes from './domains/genie/routes/genieExport.ts'
import registerBrandingRoutes from './domains/branding/routes/branding.ts'
import registerStudioAgentRoutes from './domains/agents/routes/studioAgents.ts'
import registerAgentCatalogRoutes from './domains/agents/routes/agentCatalog.ts'
import registerAdminAgentShareRoutes from './domains/agents/routes/adminAgentShares.ts'
import registerAdminAgentCatalogRoutes from './domains/agents/routes/adminAgentCatalog.ts'
import registerA2aOauthRoutes from './domains/agents/routes/a2aOauth.ts'
import registerNotificationRoutes from './routes/notifications.ts'
import registerEventRoutes from './domains/events/routes.ts'
import { eventHub } from './domains/events/hub.ts'
import { startAgentScheduler, startScheduleEngine } from './domains/schedules/index.ts'
import { schedulesEngineGuard } from './domains/schedules/engineGuard.ts'
import { readNonProdMarker } from './db/agentScheduler.ts'
import { onScheduleDispatch, scheduleClaimGate, scheduleKeepAlive, scheduleRotation, wireScheduleFire } from './domains/schedules/fireWiring.ts'
import { noteLegacySchedulesIdentity } from './domains/schedules/grantDispatch.ts'
import { logger } from './log.ts'
import { APP_VERSION } from './version.ts'

// Resolve the app root for serving the built frontend. In the bundled CJS
// build, Node's native __dirname is the bundle's folder (server-dist/); in ESM
// dev we derive it from import.meta.url. `typeof __dirname` is safe in both.
// Kept in this entry file: both bundles (server-dist/index.cjs and the AppKit
// server-dist/appkit.mjs) sit one level below the root, like server/index.ts.
function baseDir() {
  if (typeof __dirname !== 'undefined') return __dirname
  return path.dirname(fileURLToPath(import.meta.url))
}
const DIST = path.join(baseDir(), '..', 'client', 'dist')
const PORT = parseInt(process.env.PORT || '8000', 10)

// every gateway call made while serving a request is priced into the cost
// ledger (taxímetro) — see server/usage.ts
setUsageSink(recordUsage as Parameters<typeof setUsageSink>[0])

// which build is running: the first thing to check in an incident
logger.info(`AI Prism version ${APP_VERSION ?? 'unknown'}`)
// the runtime the process actually got (Node version, which OTEL_* variables exist: names only, never values)
logger.info(`runtime ${JSON.stringify({ node: process.versions.node, otelVars: Object.keys(process.env).filter((k) => k.startsWith('OTEL_')).sort() })}`)

const app = express()
installMiddleware(app)

// Route modules, mounted in this order. A new endpoint goes in a new
// server/routes/<name>.js appended to this list (one line). Each module
// registers its routes directly on `app`, not on an express.Router, so the
// app-wide :id/:messageId check from installMiddleware applies to them.
const routes = [
  registerAdminRoutes,
  registerModelRoutes,
  registerSessionRoutes,
  registerToolsSearchRoutes,
  registerMcpConnectionRoutes,
  registerMcpCatalogRoutes,
  registerUcSkillsRoutes,
  registerUcSkillsUserRoutes,
  registerTourRoutes,
  registerPinRoutes,
  registerSkillRoutes,
  registerDeckTemplateRoutes,
  registerDeckRoutes,
  registerImageRoutes,
  registerSpreadsheetRoutes,
  registerDocumentRoutes,
  registerTurnRoutes,
  registerTurnRunRoutes,
  registerToolApprovalRoutes,
  registerMessageRoutes,
  registerHealthRoutes,
  registerCostRoutes,
  registerWebSearchRoutes,
  registerAdminSettingsRoutes,
  registerProjectRoutes,
  registerMemoryRoutes,
  registerAdminUsageRoutes,
  registerAgentRoutes,
  registerAdminAgentRoutes,
  registerAdminScheduleRoutes,
  registerMcpAppsRoutes,
  registerEgressRoutes,
  registerGeoRoutes,
  registerModelRoutingRoutes,
  registerShareRoutes,
  registerArtifactRoutes,
  registerArtifactVersionRoutes,
  registerArtifactThumbnailRoutes,
  registerAdminShareRoutes,
  registerAdminObservabilityRoutes,
  registerGenieExportRoutes,
  registerPreferencesRoutes,
  registerOauthConnectionRoutes,
  registerSchedulesRotateKeyRoutes,
  registerBrandingRoutes,
  registerStudioAgentRoutes,
  registerAgentCatalogRoutes,
  registerAdminAgentShareRoutes,
  registerAdminAgentCatalogRoutes,
  registerA2aOauthRoutes,
  registerNotificationRoutes,
  registerEventRoutes,
  registerScheduleRoutes,
  registerScheduleProposalRoutes,
  registerScheduleGrantRoutes,
]
for (const register of routes) register(app)

// the static frontend after every API route: its catch-all answers the rest
registerStaticRoutes(app, DIST)

// last: anything no route caught answers a generic JSON error (detail in the log)
app.use(finalErrorHandler())

// No retention timer (D52): the retention, ephemeral, share and turn sweeps run lazily, started by the first authenticated request after an hour
// (server/maintenance.ts, touched by the auth middleware; RETENTION_SWEEP=off disables them), so an idle app never wakes its database.
// scheduled agents (server/domains/schedules/index.ts; off unless AGENTS_ENABLED=1, which also needs the admin's setting).
// No stop() on SIGTERM: this boot has no shutdown hook; a run cut off by a redeploy is failed as lease_expired by the
// next tick of any instance and never re-run (ADR-0018).
if (!process.env.NODE_TEST_CONTEXT) startAgentScheduler()
// scheduled tasks (sched-t1/t3; off unless SCHEDULES_ENABLED=1): the engine claims due slots and fires each in this process with the owner's offline grant (the turns run as the user,
// never as the app SP). No stop(), like the agent scheduler: a dispatch that dies with the process is failed by the next claim.
// a leftover SCHEDULES_IDENTITY (the retired rollback switch) is ignored and said so once; it never fails boot
if (!process.env.NODE_TEST_CONTEXT) noteLegacySchedulesIdentity()
if (!process.env.NODE_TEST_CONTEXT && process.env.SCHEDULES_ENABLED === '1') {
  wireScheduleFire()
  // the engine (and with it the keep-alive and the key rotation) starts only inside the deployment of record: a local process sharing the database must never mint
  // against real grants (server/domains/schedules/engineGuard.ts, design §15.19.3)
  void schedulesEngineGuard({ nonProd: readNonProdMarker }).then((guard) => {
    if (!guard.ok) return logger.warn('schedule engine: not started', { code: guard.reason })
    startScheduleEngine({ onDispatch: onScheduleDispatch, claimGate: scheduleClaimGate, keepAlive: scheduleKeepAlive, rotation: scheduleRotation })
  })
}

// SIGTERM (a redeploy): the detached turns this process holds are stopped with keep-the-partial and given a few seconds to commit
// (server/domains/chat/turnRunner.ts drain). Exactly ONE owner drains: under AppKit (APPKIT_BOOT=1) AppKit owns the signal and the exit, and the turnDrain
// plugin's shutdown() (server/appkit.ts) runs the drain inside its budget, so no handler is registered here; on the plain boot Node would not
// exit once a listener exists, so this one drains and exits.
if (!process.env.NODE_TEST_CONTEXT && process.env.APPKIT_BOOT !== '1') {
  process.once('SIGTERM', () => {
    // F5: every open /api/events stream is told `bye shutdown` (its EventSource reconnects with Last-Event-ID, to whichever instance is up)
    void eventHub.close('shutdown').catch(() => {})
    void drainTurns(8000)
      .catch(() => {})
      .finally(() => process.exit(0))
  })
}

// APPKIT_BOOT=1: server/appkit.ts (AppKit `createApp`) mounts this app inside
// AppKit's server plugin instead of listening here. Default boot path unchanged.
if (process.env.APPKIT_BOOT !== '1') {
  app.listen(PORT, listenHost(), () => {
    logger.info(`AI Prism listening on :${PORT}`)
  })
}

export { app }
