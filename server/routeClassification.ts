// The route classification table (ui-polish-r3 SH7, design §2 "Testability" and risk 1: "P7 widens every session query path. A missed call
// site is either an IDOR or a broken write. The route classification test is the gate").
//
// Every HTTP route that reaches a chat (a session and what hangs off it) or an artifact (a deck, spreadsheet, document or image) is listed
// here with the LIVE rank it needs. The ranks are the ones of the share roles (server/domains/artifacts/shareAccess.ts), plus the owner:
//
//   1  read             view, edit, manage and the owner       the thread, an artifact, an export
//   2  post / edit      edit, manage and the owner             a new turn, a studio save, an AI edit (all with the caller's OWN token)
//   3  rewrite / settings  manage and the owner                regenerate, edit a prompt, switch a variant, compact, title / model / tools
//   4  owner only       the creator of the chat                delete the chat or an artifact, move a chat into a project
//   0  none             the route never reaches a chat or an artifact of someone else (it lists the caller's own rows, or touches neither)
//
// server/routeClassification.test.ts fails the build when a registered route is in neither this table nor NOT_REACHING (a new route must
// be classified on purpose), when an entry names a route that does not exist, or when a rank is not one of the above. The route test
// tests/routes/live.test.mjs then seeds one live share per rank and calls each entry as view / edit / manage / owner / a stranger.
//
// `how` names the helper that enforces the rank in the SQL (server/ownerScopedWrites.ts), so a reviewer can tell the call site from the table:
//   access   sessionAccessSql (1)       post   sessionPostSql (2)       history   historyWriteSql (3)       settings   sessionSettingsSql (3)
//   owner    ownSessionSql (4)          artifact   artifactReadSql / artifactWriteSql (server/domains/artifacts/artifactAccess.ts)
//   share    shareRank (the share's own ranks: server/domains/artifacts/shareAccess.ts)      own   the caller's own rows only (user_email = me)

export type Rank = 0 | 1 | 2 | 3 | 4
export type How = 'access' | 'post' | 'history' | 'settings' | 'owner' | 'artifact' | 'share' | 'own' | 'project'

export interface RouteClass {
  /** the live rank the route needs on the chat or the artifact (0 = it never reaches somebody else's) */
  rank: Rank
  how: How
  /**
   * the answer to a caller below the rank who can see the source: 403 with this code, or, for 'not_found', the same 404 body a stranger
   * gets (the route hides that the source exists at all). A stranger always gets 404, or 403 for a forged id on /api/chat.
   */
  below?: 'share_read_only' | 'artifact_read_only' | 'not_owner' | 'forbidden' | 'not_found'
  note?: string
}

export const ROUTE_CLASSES: Readonly<Record<string, RouteClass>> = Object.freeze({
  // ---- chats -------------------------------------------------------------------------------------------------------------------
  'GET /api/sessions': { rank: 0, how: 'own', note: 'the caller’s own chats; live chats shared with her are listed by GET /api/shares?direction=in' },
  'GET /api/search': { rank: 0, how: 'own', note: 'semantic search over the caller’s own history (pgvector)' },
  'GET /api/sessions/:id': { rank: 1, how: 'access', note: 'carries { share: { mode: "live", myRole, owner } } for a recipient' },
  'GET /api/sessions/:id/messages': { rank: 1, how: 'access', note: 'tool payloads of other people’s turns stay author-only' },
  'GET /api/sessions/:id/turn': { rank: 0, how: 'own', note: 'the caller’s OWN active run on a chat she can open (runs are owner-scoped; 404 for a chat she cannot see)' },
  'GET /api/turns/:runId/events': { rank: 0, how: 'own', note: 'a detached turn’s events: only its owner (404 for anyone else, never the stream)' },
  'POST /api/turns/:runId/background': { rank: 0, how: 'own', note: 'marks the caller’s OWN run as left behind (404 for anyone else’s)' },
  'GET /api/turns/unread': { rank: 0, how: 'own', note: 'the caller’s own unread turns: ids and a status, never content' },
  'POST /api/sessions/:id/turn/opened': { rank: 0, how: 'own', note: 'clears the caller’s OWN unread mark of a chat; another user’s call changes nothing' },
  'POST /api/tool-approvals/:id/decision': { rank: 0, how: 'own', note: 'answers the caller’s OWN pending approval of a write MCP call (RLS + owner_email + one-time nonce; 404 for anyone else’s)' },
  'POST /api/turns/:runId/cancel': { rank: 0, how: 'own', note: 'stops the caller’s OWN run (404 for anyone else’s)' },
  'PATCH /api/sessions/:id': { rank: 3, how: 'settings', below: 'share_read_only' },
  'DELETE /api/sessions/:id': { rank: 4, how: 'owner', below: 'not_owner', note: 'only the creator deletes the chat (D83)' },
  'POST /api/sessions/:id/compact': { rank: 3, how: 'history', below: 'share_read_only' },
  'POST /api/chat': { rank: 2, how: 'post', below: 'share_read_only', note: 'with a sessionId; admitted BEFORE the SSE stream opens; a new chat has no source' },
  'POST /api/sessions/:id/continue': { rank: 2, how: 'post', below: 'share_read_only', note: 'admitted before the SSE stream opens' },
  'POST /api/sessions/:id/messages/:messageId/regenerate': { rank: 3, how: 'history', below: 'share_read_only', note: 'admitted before the SSE stream opens' },
  'PATCH /api/messages/:id/activate': { rank: 3, how: 'history', below: 'share_read_only' },
  'POST /api/sessions/:id/messages/:messageId/edit': { rank: 3, how: 'history', below: 'share_read_only' },
  'POST /api/sessions/:id/messages/:messageId/question-answers': { rank: 3, how: 'history', below: 'share_read_only' },
  'POST /api/sessions/:id/messages/:messageId/tool-calls/:callId/full-export': { rank: 0, how: 'project', note: 'item 34 (D24): the creator of a personal chat, or a member of the project of a project chat, with her OWN token; a live-share recipient gets the same 404 as a stranger (server/db/genieExport.ts)' },
  'GET /api/full-exports/:exportId': { rank: 0, how: 'own', note: 'an export belongs to whoever started it (in-memory registry bound to the e-mail; 404 for anyone else)' },
  'GET /api/full-exports/:exportId/file': { rank: 0, how: 'own', note: 'the streamed CSV; same binding as the status' },
  'DELETE /api/full-exports/:exportId': { rank: 0, how: 'own', note: 'cancels the statement; same binding as the status' },
  'GET /api/projects/:id/sessions': { rank: 0, how: 'project', note: 'project chats: the project’s own membership; a live share never reaches a project chat (D88)' },
  'POST /api/projects/:id/sessions': { rank: 4, how: 'owner', below: 'not_owner', note: 'attach: only the creator, and 409 live_shared while a valid live share of the chat exists (F2)' },
  'DELETE /api/projects/:id/sessions/:sessionId': { rank: 0, how: 'project', note: 'detach: a project chat, the creator with manage' },
  'POST /api/mcp-apps/:toolCallId/tools/call': { rank: 2, how: 'post', below: 'share_read_only', note: 'a View’s tool call runs with the caller’s token: a poster, never a viewer' },
  'GET /api/mcp-apps/:toolCallId/context': { rank: 1, how: 'access', note: 'author-only payload (403 payload_author_only for another participant’s call)' },
  'GET /api/mcp-apps/view/:toolCallId': { rank: 1, how: 'access', note: 'author-only payload' },

  // ---- artifacts ---------------------------------------------------------------------------------------------------------------
  'GET /api/decks/:id': { rank: 1, how: 'artifact' },
  'PATCH /api/decks/:id': { rank: 2, how: 'artifact', below: 'artifact_read_only', note: 'a save names its base revision; without one it is 428 revision_required once the artifact is live-shared' },
  'POST /api/decks/:id/tweak': { rank: 2, how: 'artifact', below: 'artifact_read_only', note: 'AI edit with the caller’s token; 428 without a base revision on a live-shared artifact' },
  'POST /api/decks/:id/export-html': { rank: 1, how: 'artifact' },
  'GET /api/spreadsheets/:id': { rank: 1, how: 'artifact' },
  'GET /api/spreadsheets/:id/export': { rank: 1, how: 'artifact' },
  'PATCH /api/spreadsheets/:id': { rank: 2, how: 'artifact', below: 'artifact_read_only' },
  'POST /api/spreadsheets/:id/tweak': { rank: 2, how: 'artifact', below: 'artifact_read_only' },
  'GET /api/documents/:id': { rank: 1, how: 'artifact' },
  'GET /api/documents/:id/export': { rank: 1, how: 'artifact' },
  'PATCH /api/documents/:id': { rank: 2, how: 'artifact', below: 'artifact_read_only' },
  'POST /api/documents/:id/tweak': { rank: 2, how: 'artifact', below: 'artifact_read_only' },
  'GET /api/images/:id': { rank: 1, how: 'artifact', note: 'no edit route: an image share is view or manage' },
  'GET /api/artifacts': { rank: 0, how: 'own', note: 'the caller’s own and project artifacts (scopes shared_with_me / shared_by_me answer 400 scope_not_available, as SH3 shipped)' },
  'GET /api/artifacts/:kind/:id/chat-snapshots': { rank: 4, how: 'owner', below: 'not_found', note: 'SH6: counts the live chat snapshots that contain the artifact; countChatSnapshotsTx answers only the creator of the artifact’s chat (s.user_email = me), anyone else, a live manager included, gets the same 404 artifact_not_found as a stranger' },
  'DELETE /api/artifacts/:kind/:id': { rank: 4, how: 'owner', below: 'not_owner', note: 'only the creator of the artifact’s chat deletes it (D83; the restrictive 0026 gate repeats it)' },
  // the versions API (versioning-v3): reads are rank 1 (a live view recipient reads every version); save version and restore write the head, so rank 2 like a studio save
  'GET /api/artifacts/:kind/:id/state': { rank: 1, how: 'artifact', note: 'the phase only while the lease is live; a stranger gets the same 404 as a missing artifact, never a busy' },
  'GET /api/artifacts/:kind/:id/thumbnail': { rank: 1, how: 'artifact', note: 'charts-c7: a 640x360 SVG of the head (?r=) or of a sealed version (?v=); the access query runs before the in-process cache; no admin path; missing and not yours are the same 404' },
  'GET /api/artifacts/:kind/:id/versions': { rank: 1, how: 'artifact', note: 'metadata only, never content' },
  'GET /api/artifacts/:kind/:id/versions/:n': { rank: 1, how: 'artifact', note: '404 version_not_found for missing, open, another artifact’s or unreadable' },
  'GET /api/artifacts/:kind/:id/versions/:n/export': { rank: 1, how: 'artifact', note: 'xlsx / docx / md of THAT version' },
  'POST /api/artifacts/:kind/:id/versions/:n/export': { rank: 1, how: 'artifact', note: 'a deck version’s native pptx from the client’s paint-ops (read: it writes nothing)' },
  'POST /api/artifacts/:kind/:id/versions': { rank: 2, how: 'artifact', below: 'artifact_read_only', note: 'save version: seals the draft as vN+1 of the SAME artifact; If-Match; no lease; 409 <kind>_busy under a foreign lease' },
  'POST /api/artifacts/:kind/:id/versions/:n/restore': { rank: 2, how: 'artifact', below: 'artifact_read_only', note: 'restore: vN+1 = vK on the SAME artifact (never a new row); If-Match; no lease; 409 <kind>_busy under a foreign lease' },

  // ---- shares: the rank is the SHARE's own (shareRank), not the source's (sourceRank); see server/domains/artifacts/shareAccess.ts ----------------------
  'POST /api/shares': { rank: 4, how: 'share', note: 'the owner of the source (live: also the maxRole policy and 409 use_project_membership)' },
  'GET /api/shares/preview': { rank: 4, how: 'share' },
  'GET /api/shares': { rank: 0, how: 'share', note: 'the shares the caller made or received' },
  'GET /api/shares/:token': { rank: 1, how: 'share', note: 'one 404 body for every way of not being able to read it' },
  'PATCH /api/shares/:token': { rank: 4, how: 'share', below: 'not_owner' },
  'DELETE /api/shares/:token': { rank: 4, how: 'share', below: 'not_owner' },
  'GET /api/shares/:token/recipients': { rank: 1, how: 'share' },
  'POST /api/shares/:token/recipients': { rank: 3, how: 'share', note: 'live: manage up to manage (and maxRole); snapshot: the owner, role view' },
  'PATCH /api/shares/:token/recipients/:kind/:principal': { rank: 3, how: 'share', note: 'live only' },
  'DELETE /api/shares/:token/recipients/:kind/:principal': { rank: 3, how: 'share', note: 'a manager, the owner, or the recipient herself (leave)' },
  'POST /api/shares/:token/fork': { rank: 1, how: 'share', note: 'both modes; a live fork builds the snapshot under the forker’s own RLS (buildSnapshot); a `versions` share needs versionNo and copies that one version (v1 `fork`)' },
  'GET /api/shares/:token/thumbnail': { rank: 1, how: 'share', note: 'charts-c7: a listed version of a `versions` share (?v=), or the head of a live artifact share; private, no-cache + ETag so a revoked share is a 404 on revalidation; every failure is the one 404' },
  'GET /api/shares/:token/versions': { rank: 1, how: 'share', note: 'a `versions` share: the listed versions, metadata only; every other shape and every failure is the one 404' },
  'GET /api/shares/:token/versions/:n': { rank: 1, how: 'share', note: 'a `versions` share: ONE listed version with its content; an unlisted number, the head’s, and every failure to read are the one 404' },
  'GET /api/shares/:token/versions/:n/export': { rank: 1, how: 'share', note: 'xlsx / docx / md of a listed spreadsheet or document version' },
  'POST /api/shares/:token/versions/:n/export': { rank: 1, how: 'share', note: 'a listed deck version’s native pptx from the client’s paint-ops, slide count guarded (read: it writes nothing)' },
  'GET /api/shares/:token/images/:imageId': { rank: 1, how: 'share', note: 'snapshot images only' },
})

/**
 * Routes that reach no chat and no artifact of anyone else, by the whole `METHOD path` line: administration (every row is admin-scoped or
 * global), the caller's own settings and connections, the catalogs, the health probes and the static files. A route missing from both
 * this list and ROUTE_CLASSES fails server/routeClassification.test.ts.
 */
export const NOT_REACHING: readonly RegExp[] = Object.freeze([
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/admin\//, // admin settings, audit, catalogs, usage, skills sources
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/admins(\/|$)/,
  /^(GET|POST|PATCH|DELETE) \/api\/agents(\/|$)/, // the caller's own agents and their runs (own rows)
  /^(GET|DELETE) \/api\/a2a\/oauth(\/|$)/, // the caller's own OAuth connections to the providers of A2A agents (own rows of user_oauth_tokens; the flow is bound to her email)
  /^GET \/api\/agent-catalog$/, // the agents the caller can run (cards only; each source answers with the caller's identity)
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/studio-agents(\/|$)/, // Studio agents: the caller's rank on an AGENT (owner, editor, user); no chat, no artifact
  /^(GET|POST) \/api\/studio-agent-runs(\/|$)/, // the caller's own runs (runner-only)
  /^GET \/api\/schedules\/grant\/(start|callback)$/, // the offline grant's sign-in: the state names the caller and her browser, the row written is her OWN schedule_grants row (owner-scoped; no chat, no artifact)
  /^(GET|POST|DELETE|PATCH) \/api\/schedules(\/[:\w]+(\/(runs|pause|resume|run))?)?$/, // "Meus agendamentos": the caller's own schedules and runs (user_email / owner_email = me on every query; a run's chat is only read to mark it opened, by the owner's own run row)
  /^POST \/api\/schedules\/proposals\/accept$/, // the click on a proposal card saves a schedule of the caller's OWN (owner-scoped insert; no chat, no artifact)
  /^(GET|POST) \/api\/notifications(\/|$)/, // the caller's own notifications
  /^GET \/api\/events$/, // F5: the caller's own event stream (ids and statuses of her own runs)
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/deck-templates(\/|$)/, // design systems, not chats
  /^(GET|POST|DELETE) \/api\/mcp\/connections(\/|$)/,
  /^GET \/api\/mcp-apps\/status$/,
  /^(GET|POST|PATCH|DELETE) \/api\/memory(\/|$)/, // the caller's own memories
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/skills(\/|$)/,
  /^GET \/api\/(models|image-models|tool-policy|usage\/summary|costs|costs\/meta|health|me|keepalive)$/, // usage/summary sums the caller's own ledger rows
  /^PUT \/api\/image-models\/selected$/,
  /^GET \/api\/branding(\/fonts\.css|\/fonts\/s\/:family\/:version\/:file)?$/, // the org's white-label look and its proxied brand fonts (global, no identity)
  /^GET \/api\/geo\/:file$/, // public reference geometry (Natural Earth, IBGE): no chat, no artifact, no identity (charts C3)
  /^(GET|PUT) \/api\/preferences$/, // the caller's own display preferences
  /^GET \/api\/oauth-connection$/, // the caller's own view of the optional OAuth connection (org state and her own grant)
  /^(GET|PUT|DELETE) \/api\/pins(\/:kind\/:ref)?$/, // the caller's own pins (user_pins, owner-only); a target is checked against what she can see
  /^(GET|PUT) \/api\/tour$/, // the caller's own first-visit tour state (user_tour, owner-only)
  /^GET \/api\/tools\//, // the tool catalogs and their search
  /^(GET|POST|PATCH|DELETE|PUT) \/api\/projects(\/:id)?(\/(files|members)(\/.*)?)?$/, // projects, their files and members (membership routes of SH1)
  /^GET \*$/, // the static client
])

/** `METHOD path` lines the route table of Express registers, to compare with the two lists above. */
export const classify = (line: string): 'classified' | 'not_reaching' | 'missing' =>
  Object.hasOwn(ROUTE_CLASSES, line) ? 'classified' : NOT_REACHING.some((re) => re.test(line)) ? 'not_reaching' : 'missing'
