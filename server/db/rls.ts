// Row-level security (W2-1, migration 0003): which app table gets which policy.
//
// The app connects as ONE Postgres role for every user (the app's service
// principal: not the table owner, no BYPASSRLS). Every app table has ENABLE +
// FORCE ROW LEVEL SECURITY, and withTx (server/db/pool.js) sets, per
// transaction, app.user_email (the signed-in user) and app.is_admin ('on' only
// for a write an admin route asked for). No setting = no rows.
//
//   direct   user_email = app.user_email                        (read and write; a
//            write that references a session also needs that session to be the caller's)
//   session  the row's chat_sessions row is the caller's        (EXISTS … chat_sessions)
//   message  the row's chat_messages row is in a caller session (EXISTS … messages ⋈ sessions)
//   mixed    read own OR scope = 'global'; write own (scope 'user') OR (scope 'global' AND admin)
//   global   read all; write only with app.is_admin = 'on'
//   settings (0007) app_settings: read all; write with the admin flag, except the
//            retention sweep's own stamp (maintenance identity, server/retention.js)
//   audit    (0007) admin_audit: read and insert with the admin flag (the sweep
//            inserts its own 'system' rows); no update/delete policy (append-only)
// 0007 also adds the sweep's aipr_* policies on chat_sessions / chat_images.
//   project  (0005, W2-3) projects / project_members / project_files: members read
//            (ai_prism.aip_project_rank), manage+ writes, the owner deletes. 0005
//            also adds aipj_* policies to the session-family tables: members of a
//            project read and post in its chats, and a RESTRICTIVE gate on
//            chat_sessions hides a project chat from everybody who is not a
//            member (its creator included, once she left). project_members is
//            ENABLE without FORCE: the membership function (SECURITY DEFINER,
//            owned by the table owner) reads it; every other role is bound.
//   ledger   (0010) usage_ledger keeps its owner policy and gains aipa_admin_read: a
//            SELECT-only policy keyed on app.is_admin = 'on' (with an identity), so
//            an admin transaction reads every user's rows. Only server/db/adminUsage.js
//            does, and it returns aggregates (the admin web-search cost tile)
//   memory   (0006) user_memories, user_memory_state: direct (own rows; a memory's
//            source session must be visible to the caller)
//   agents   (0015, W4-4a) agents, agent_runs: owner rows; an admin (flag + identity) reads
//            all agents and runs and may decide on an agent; the SCHEDULER identity (no user,
//            app.scheduler = 'on', set only by server/db/agentScheduler.ts) reads approved
//            agents and writes run bookkeeping; a BEFORE trigger (aip_agents_guard) enforces
//            the approval rules for every writer. Also aiau_sched_insert on admin_audit.
//
//   ucprefs (0028, SK2) user_skill_prefs: direct (own rows only); chat_sessions.skill_modes rides on the chat's own policies.
//   ucskills (0025, SK1) uc_skill_releases: global read, write with the admin flag; the pinned text of each released UC skill.
//
// schema_migrations has no RLS (no user data; the app role can only SELECT it).
// Kept equal to the lists in 0003_rls.{up,down}.sql (and 0007 for the tables it
// creates) and to APP_TABLES (server/db/grants.js) by server/rls.test.js.

export const RLS_DIRECT_TABLES = Object.freeze([
  'chat_sessions',
  'chat_decks',
  'chat_spreadsheets',
  'chat_documents',
  'chat_images',
  'usage_ledger',
  'user_mcp_connections',
  'user_template_selection',
  'user_image_model_selection',
])

export const RLS_SESSION_TABLES = Object.freeze([
  'chat_messages',
  'chat_genie_conversations',
  'chat_compactions',
  'chat_message_embeddings',
])

export const RLS_MESSAGE_TABLES = Object.freeze(['chat_tool_calls'])

export const RLS_PER_USER_TABLES = Object.freeze([...RLS_DIRECT_TABLES, ...RLS_SESSION_TABLES, ...RLS_MESSAGE_TABLES])

export const RLS_MIXED_TABLES = Object.freeze(['deck_templates', 'skills'])

export const RLS_GLOBAL_ADMIN_TABLES = Object.freeze(['app_admins', 'app_mcp_catalog', 'app_tool_policy', 'model_catalog_overrides'])

// created with their policies by 0007_settings_audit (not in 0003, not in 0002's APP_TABLES)
export const RLS_SETTINGS_TABLES = Object.freeze(['app_settings'])
export const RLS_AUDIT_TABLES = Object.freeze(['admin_audit'])
export const RLS_0007_TABLES = Object.freeze([...RLS_SETTINGS_TABLES, ...RLS_AUDIT_TABLES])

// created with their policies by 0005_projects (W2-3)
export const RLS_PROJECT_TABLES = Object.freeze(['projects', 'project_members', 'project_files'])
export const RLS_0005_TABLES = RLS_PROJECT_TABLES
// RLS on (ENABLE) but not FORCE: see 'project' above
export const RLS_NOT_FORCED_TABLES = Object.freeze([
  'project_members',
  'shares',
  'share_recipients',
  'oauth_connection_health',
  'studio_agents',
  'studio_agent_versions',
  'studio_agent_members',
  'agent_share_requests',
  'user_notifications',
])
// created with their policies by 0006_user_memories (direct family: own rows only)
export const RLS_0006_TABLES = Object.freeze(['user_memories', 'user_memory_state'])

// created with their policies and trigger by 0015_agents (W4-4a)
export const RLS_0015_TABLES = Object.freeze(['agents', 'agent_runs'])

// created with their policies by 0025_uc_skills (SK1): the admin's pinned releases of UC skills. Global family: every user
// reads, a write needs the admin flag (the 0007 app_settings shape).
export const RLS_0025_TABLES = Object.freeze(['uc_skill_releases'])

// created with their policies, functions and triggers by 0027_shares (ui-polish-r3 SH5). ENABLE without FORCE, like project_members: the
// definer functions of the share set read them as their owner (see RLS_NOT_FORCED_TABLES)
export const RLS_0027_TABLES = Object.freeze(['shares', 'share_recipients'])

// created with its policy by 0028_uc_skill_prefs (SK2): each user's mode per released UC skill. Direct family: own rows only.
export const RLS_0028_TABLES = Object.freeze(['user_skill_prefs'])

// created with its policy by 0033_user_preferences (v2-scope w1-confidence): each user's display preferences. Direct family: own rows only.
export const RLS_0033_TABLES = Object.freeze(['user_preferences'])
// created with its policy by 0034_user_tour (w1-tour): where each user is in the first-visit tour. Direct family: own rows only.
export const RLS_0034_TABLES = Object.freeze(['user_tour'])

// created with their policies, functions and triggers by 0036_artifact_versions (v2-scope versioning-v1): the immutable version history of the three
// editable artifact kinds, written only by triggers on the head tables, and the versions a `versions` share lists. Both ENABLE + FORCE.
export const RLS_0036_TABLES = Object.freeze(['artifact_versions', 'share_versions'])

// created with their policies by 0039_turn_runs (v2-scope runner-t1): a detached turn (one running run per chat) and its replayable event batches.
// Owner-only (aitr_* policies, InitPlan form, no admin read: events are transient content), ENABLE + FORCE.
export const RLS_0039_TABLES = Object.freeze(['turn_runs', 'turn_events'])

// created with its policy and its SECURITY DEFINER writer by 0042_oauth_connection (v2-scope runner-t7, D60): the one health row of the optional OAuth
// connection. ENABLE without FORCE: the definer function oauth_connection_report() writes it as the table owner; the app role only reads it (one
// SELECT policy, no write policy), see RLS_NOT_FORCED_TABLES.
export const RLS_0042_TABLES = Object.freeze(['oauth_connection_health'])

// created with their policies by 0043_studio_agents (v2-scope agents-t1): Studio agents, their immutable versions, members and runs. The first three
// are read by the SECURITY DEFINER rank functions as their owner (see RLS_NOT_FORCED_TABLES); the runner's runs are FORCE.
export const RLS_0043_TABLES = Object.freeze(['studio_agents', 'studio_agent_versions', 'studio_agent_members', 'studio_agent_runs'])

// created with their policies by 0044_agent_sharing (v2-scope agents-t1): the admin-curated share requests and the notification inbox
// (both written by definer functions as their owner, so not FORCE).
export const RLS_0044_TABLES = Object.freeze(['agent_share_requests', 'user_notifications'])

// created with their policies by 0045_agent_catalog (v2-scope agents-t2): the admin-curated agent catalog (everyone reads, an admin writes), each user's
// per-agent state, the A2A context ids of a chat session and the encrypted per-user OAuth tokens. All ENABLE + FORCE (no definer reads them).
export const RLS_0045_TABLES = Object.freeze(['agent_catalog', 'user_agent_state', 'agent_contexts', 'user_oauth_tokens'])

// created with its policies by 0052_a2a_oauth_state_ledger (v2-scope agents-t11): the shared single-use ledger of the OAuth `state` of A2A agents (sha256 of a
// nonce and an expiry: nothing per-user). ENABLE + FORCE (no definer reads it).
export const RLS_0052_TABLES = Object.freeze(['a2a_oauth_states'])

// created with their policies and the guard trigger by 0054_schedules (v2-scope sched-t1): scheduled tasks that run as the user.
// Owner rows; an admin reads and pauses schedules only; the SCHEDULER identity claims and keeps bookkeeping; schedule_contents is owner-only (no admin,
// no scheduler policy). All ENABLE + FORCE (no definer reads them).
export const RLS_0054_TABLES = Object.freeze(['schedules', 'schedule_contents', 'schedule_runs', 'schedule_dispatches'])

// created with its policy by 0055_schedule_grants (v2-scope sched-g-t1): the encrypted offline refresh token of a user's schedules. Owner-only (one policy): no admin
// and no scheduler policy. ENABLE + FORCE (no definer reads it).
export const RLS_0055_TABLES = Object.freeze(['schedule_grants'])

// created with its policies by 0056_schedule_token_keys (v2-scope sched-g-t1, zero-ops): the METADATA of the app-owned token key ring (key id, created, retired; no key
// material, which lives in UC secrets). The scheduler identity reads and writes it (the rotation leader), an admin reads it (the admin card). ENABLE + FORCE.
export const RLS_0056_TABLES = Object.freeze(['schedule_token_keys'])

// created with their policies by 0062_user_events (F5, design-2-1 §4.6): the per-user event outbox of GET /api/events (events + the per-user seq counter). Owner rows; the
// scheduler identity inserts (agent-run producers); the maintenance identity reads and deletes (the retention sweep); a definer function reads the heads. ENABLE + FORCE.
export const RLS_0062_TABLES = Object.freeze(['user_events', 'user_event_heads'])

// created with its policy by 0063_user_pins (F1 pins): what each user pinned (chats, projects, agents, artifacts). Direct family: own rows only.
export const RLS_0063_TABLES = Object.freeze(['user_pins'])

// created with its policy by 0064_mcp_tool_approvals (SEC-D, C-06): the approvals a turn waits on for a write MCP call. Owner-only (one policy), ENABLE + FORCE.
export const RLS_0064_TABLES = Object.freeze(['mcp_tool_approvals'])

export const RLS_TABLES = Object.freeze([
  ...RLS_PER_USER_TABLES,
  ...RLS_MIXED_TABLES,
  ...RLS_GLOBAL_ADMIN_TABLES,
  ...RLS_0007_TABLES,
  ...RLS_0005_TABLES,
  ...RLS_0006_TABLES,
  ...RLS_0015_TABLES,
  ...RLS_0025_TABLES,
  ...RLS_0027_TABLES,
  ...RLS_0028_TABLES,
  ...RLS_0033_TABLES,
  ...RLS_0036_TABLES,
  ...RLS_0034_TABLES,
  ...RLS_0039_TABLES,
  ...RLS_0042_TABLES,
  ...RLS_0043_TABLES,
  ...RLS_0044_TABLES,
  ...RLS_0045_TABLES,
  ...RLS_0052_TABLES,
  ...RLS_0054_TABLES,
  ...RLS_0055_TABLES,
  ...RLS_0056_TABLES,
  ...RLS_0062_TABLES,
  ...RLS_0063_TABLES,
  ...RLS_0064_TABLES,
])
