# Agents

**English** · [Português (Brasil)](pt-BR/agents.md) · [Español](es/agents.md)

AI Prism has one place for agents: the **Agents** tab (`#/agents`). It lists every agent a person can use, wherever it
comes from, and any of them can be called from a chat. This page explains the three sources, how Agent Studio agents
are built, versioned and shared, how A2A agents are registered and which credential each one uses, and how
[scheduled agents](#scheduled-agents) work.

Two rules hold for every source, and they are the ones to read before anything else:

- **A run acts as the person who started it, with their own credentials.** This holds for Studio agents, Unity Gateway
  agents and A2A agents on `databricks-obo` or `oauth2-user`. Sharing an agent never shares data access: the person who
  runs it uses their own token, so they see only the data they could already see. There is one exception, and it is
  visible: an A2A agent on `app-credential` runs as the app (it shows **Runs as the app**). A
  [scheduled agent](#scheduled-agents) also acts as its **owner**, through the owner's offline authorization.
- **An agent that calls another agent is not allowed.** A run is one level deep: inside a run, no Studio, A2A or Unity
  agent is offered as a tool.

## The unified catalog

The catalog has three sources. Each card carries a **source badge**, which is the only difference between them in the
interface.

| Badge | What it is | Who sees it |
|---|---|---|
| **Studio** | An agent built in Agent Studio. | Its owner, the people and groups it was shared with, and everyone in a workspace or account share an administrator approved. |
| **A2A** | An external agent that speaks the A2A protocol, registered and turned on by an administrator. | Everyone, while it is on. |
| **Unity Gateway** | A Model Serving agent endpoint of the workspace. | The people who have `CAN_QUERY` on the endpoint. |

The tab has a search box and the filters **All**, **Mine**, **Shared with me**, **Unity Gateway** and **A2A**. A card
shows its state (**Ready**, **Sign-in needed**, **No access**, **Unavailable**, **Invalid card**) and, for an A2A agent
that uses the app's own credential, the chip **Runs as the app**. **Use in chat** (or `@` in the composer) puts the agent
in the conversation, and the model may also call it as a tool. If one source is slow or down, the others still list and
the tab says which one failed.

The list comes from `GET /api/agent-catalog`. Only an explicit `false` in the `agents_catalog_enabled` setting turns the
whole catalog off; the routes then answer `404 agents_disabled`.

## Agent Studio

Agent Studio (`#/agents/studio/:id`, started with **Create agent**) is a graph editor. The palette has nodes in five
categories: trigger, AI, logic, **Approval** and output. You connect them on the canvas, set each node in the
inspector, and see problems marked on the nodes. A person can own 25 Studio agents.

**Every save is a version.** Saving writes the next immutable version of the graph; nothing is overwritten. Saving what
the latest version already is makes no new one. Two people saving at once is refused with `409 version_conflict`, and
the editor offers to reload. **Publish** pins one existing version: the one people you shared the agent with run.
Publishing never creates a version, and a draft with open problems can be saved but not published. **Load as draft**
copies an old version back into the editor.

The side panel has three tabs:

- **Node**: the settings of the selected node.
- **Run**: type an input and press **Run**. The steps appear live with their working and waiting times, and **Stop**
  cancels. If the editor has unsaved changes, **Save and run** saves them first as a new version, so what runs is what
  you see. The owner and editors can run any saved version; other people run the published one.
- **Versions**: the list, with **Publish**, **Run this version** and **Load as draft**.

**Approval nodes.** An **Ask for approval** node pauses the run until the person who started it presses **Approve** or
**Reject**. A node that can send data outside the workspace (a connector) also asks before it sends, and the dialog
shows what is about to be sent. A run is limited by its active time (270 s by default), by the time it spends waiting
for people (300 s and 20 approvals by default) and by a wall ceiling (`agent_studio_wall_budget_ms`, 570 s by default),
so a person who walks away does not leave a run open. A person can have three runs at once on one app instance (each process of the app counts its own runs, so the limit is not shared between instances).

Only an explicit `false` in `agent_studio_enabled` turns Studio off (`404 agents_disabled`).

## Sharing a Studio agent

**Share** in the Studio opens the sharing dialog. There are two kinds of sharing.

**People and groups.** The owner adds people (by e-mail) and groups, each as a **User** (runs the published version) or
an **Editor** (also edits, saves and publishes). Names are checked in the workspace with the owner's token before
anything is saved; if the workspace cannot confirm them, nothing is saved. It takes effect at once, and up to 200
people and groups fit on one agent. A name is stored trimmed and in lower case, for
people and groups alike, so "Data Team" and "data team" are one member; after **Save access** the list shows the
spelling that was stored. Only the owner changes the list.

**The whole workspace or account.** The owner picks a version and asks an administrator for a **workspace** share or an
**account** share. This is a request, not a grant:

1. An administrator reviews it in **Settings → Agents → Wide agent shares**. The screen shows the definition of that
   exact version (read only) and the connectors it can send data to. The agent is never run there.
2. **Approve this version** sends the hash of the version the administrator read. If the owner changed anything, the
   answer is `409 hash_mismatch` and nothing is approved.
3. **Reject** and **Revoke** need a reason of up to 500 characters.
4. **There is no self-approval.** The owner of an agent cannot decide their own request (`403 own_request`), so a
   deployment needs a second administrator.
5. The owner is told in the bell (**Notifications**). The owner can withdraw a pending request or **Stop sharing** an
   approved one at any time.

Everyone who gets the agent through a share runs the approved version, with their own token. Only an explicit `false`
in `agent_broad_share_enabled` turns this queue off.

## A2A agents

[A2A](https://a2a-protocol.org) is an open protocol for talking to agents that run elsewhere. An administrator
registers them in **Settings → Tools → A2A agents**; people then use them like any other agent.

- **Registration** takes the **Agent card URL** (https), who the call runs as, and an optional display name. The app
  reads the card with no credential and only from its own host. A new entry stays off until the card and, when needed,
  the secret check out (**Check the card and secret**), and then an administrator turns on **Available in the chat**.
  Removing an agent takes access away at once.
- **Streaming and polling.** If the card says the agent streams, the app uses a streaming call; otherwise it sends the
  message and polls the task. **Stop** in the chat sends a cancel to the remote task (`CancelTask`).
- **Safety.** Every request goes through the app's egress guard. The card cannot steer a credential to another host, and
  what the remote agent says is treated as untrusted text: it is capped and never put in an error or a log.

### The three credential strategies

| Strategy | Sends | To which hosts | The call runs as |
|---|---|---|---|
| `databricks-obo` | The person's own Databricks token. | Only this workspace, its Apps, and hosts listed as `databricks:` in `A2A_ALLOWED_HOSTS`. Never an external host. | The person. |
| `oauth2-user` | The person's own token at the provider, obtained by an authorization (PKCE). | Only the provider's host patterns. | The person. |
| `app-credential` | A secret the app reads from Unity Catalog. | Only that agent's own host. | **The app.** The remote agent loses per-person authorization, so an administrator opts in per agent and the card shows **Runs as the app**. |

A Databricks token is never the credential for an external agent, and it is never the fallback when another strategy
has nothing to send: the call fails with a sign-in request instead.

### Setting up `databricks-obo`

Register the card with **The person using it (Databricks sign-in)**. The card's host must be this workspace or one of
its Apps. To allow other Databricks hosts, the operator lists them in `A2A_ALLOWED_HOSTS`, comma separated, each as
`databricks:<host pattern>`. Entries without the `databricks:` prefix are ignored.

### Setting up `oauth2-user`

1. The operator sets `A2A_TOKEN_ENC_KEY` (32 random bytes in base64, from a secret resource, never a literal in
   `app.yaml`). It seals each person's tokens at rest (AES-256-GCM). Set `A2A_OAUTH_REDIRECT_BASE` only to override the
   address the provider sends people back to; by default the app uses `DATABRICKS_APP_URL`.
2. The administrator adds the provider under **Sign-in providers (OAuth)**, next to the A2A agents (identifier, authorization and token URLs, client id, scopes, the host patterns
   the token may be sent to, and optionally the client secret as a Unity Catalog reference). The screen shows the redirect
   address to register at the provider.
3. The administrator registers the agent with **The person, through a provider sign-in** and the provider name. The
   provider's host patterns must include the agent's own host.

For the person: when the agent needs access, the chat shows a card with **Authorize** (**Authorize again** if it
expired). After the provider sends them back, **Try again** repeats the call. **Settings → MCP connections → My
connections** lists each provider with **Connect**, **Reconnect** and **Disconnect**; Disconnect deletes the stored
tokens.

How the tokens are kept safe: the `state` of the flow is sealed, tied to the person and to the browser, valid for ten
minutes and usable once, recorded in a Postgres ledger so it holds on every replica. A token is refreshed shortly before
it expires, and an expired token is never sent. If the provider refuses the refresh (`invalid_grant`), the app deletes
exactly the credential it tried to refresh, so a newer one saved meanwhile is not lost, and the person authorizes
again. A provider that is only down does not disconnect anyone.

### Setting up `app-credential`

1. In Unity Catalog, create a secret (`catalog.schema.secret`) holding the agent's credential.
2. Register the agent with **The app itself (a Unity Catalog secret)** and the reference. Only the reference is stored.
3. If the app cannot read the secret yet, the entry shows what is missing and the statement to run (**Copy the GRANT**).
   Run it in a SQL editor as someone who can grant on that schema, with the app's service principal in place of `<sp>`:

   ```sql
   GRANT USE CATALOG ON CATALOG `catalog` TO `<sp>`;
   GRANT USE SCHEMA, READ SECRET ON SCHEMA `catalog`.`schema` TO `<sp>`;
   ```

4. **Check the card and secret** again, then turn the agent on. It cannot be turned on until the secret is readable.

The app's service principal reads the secret at call time, never a person's token. The value is kept in memory only,
for `A2A_SECRET_TTL_MS` (default five minutes, between 10 seconds and 15 minutes), and is never written to the
database, a log or a response. If Unity Catalog fails after the entry expired, the old value is not used. If the remote
agent refuses it, the app reads it once more, so a rotated secret works without a restart.

Other optional settings: `A2A_REQUEST_TIMEOUT_MS` and `A2A_STREAM_TIMEOUT_MS` (request and stream time limits).

## Unity Gateway agents

Model Serving endpoints that are agents appear as **Unity Gateway** cards. They are listed and called with the
person's own token, so the platform decides who can see and query them (`CAN_QUERY`); the app's service principal is
never used. If the platform answers 403 for one endpoint, that card is hidden for that person for ten minutes.

Unity Catalog **agent services** are not offered yet. Their documentation says runtime invocation is not available
(Beta), so the app does not list or call them. This is a fixed check in the code that changes the day an invocation
route exists.

## Scheduled agents

Scheduled agents moved: they are at `#/agents/schedules` (**Scheduled agents** in the Agents tab and the sidebar), no longer
mixed with the catalog. They are a separate feature with its own approval, described below.

A scheduled agent is a saved prompt that AI Prism runs on its own, on a schedule, with nobody at the keyboard. Each
run creates one new chat in the owner's history with the answer and any deck, workbook or document it produced.

The feature ships **off**. This page explains who an unattended run acts as and what data it can reach, because that
is the decision an administrator makes when approving an agent.

### Turning it on

Two switches, both needed:

1. The operator sets `AGENTS_ENABLED=1` in the app environment (`app.yaml`) and redeploys. Without it the routes
   answer `404 agents_disabled`, no scheduler starts and the interface is hidden. The one exception is
   `GET /api/agents/status`, which answers `200` with `{"enabled": false, "reason": "env_off"}` so the interface can
   tell that the feature is off and hide it.
2. An administrator turns agents on in Settings (the `agents_enabled` setting). While it is off, an agent can still be
   written and submitted, but it cannot be enabled and "run now" is refused.

To roll back, switch the setting off (soft), then remove `AGENTS_ENABLED` and redeploy (hard). Both keep every
definition and run history.

Administrators also set, in the same place:

| Setting | Default | Range | Meaning |
|---|---|---|---|
| `agents_max_run_cost_usd` | 1.0 | 0.05 – 50 | A run that reaches this cost stops at the next model call; the answer so far is kept with a notice. |
| `agents_approval_days` | 90 | 1 – 365 | How long an approval lasts. After that the agent stops and the owner resubmits. |

Every settings change and every decision writes one row to the admin audit log.

### Life of an agent

1. The owner writes the agent (instructions, prompt, model, tools, optional schedule) and saves it as a **draft**.
   An owner can keep 10 agents.
2. The owner **submits** it. It is now **pending**.
3. An administrator reviews the definition and **approves**, **rejects** (with a reason) or later **revokes** it. The
   screen sends the hash of the definition it showed; if the owner edited the agent in the meantime the approval is
   refused with `409` and nothing is written, so an administrator never approves something they did not read.
4. The owner **enables** the schedule. This is refused unless the agent is approved, the approval has not expired and
   the setting is on. Enabling computes the next run time from the schedule and its time zone.
5. **Run now** queues one manual run of an approved agent. While a run is queued or running, another is refused with
   `409 busy`.

**Any edit of what the administrator approved voids the approval.** The database sets the agent back to draft and
switches it off in the same statement, so no route can forget. Only the name and the description can change without
a new approval. A run always executes the approved snapshot, never the live row, and checks at its start that the
approval is still valid.

### Who an unattended run acts as

| Part of the run | Identity |
|---|---|
| The model gateway, every tool and every MCP call | **The owner**, through their offline authorization (the same one scheduled tasks use) |
| The chat, its messages and artifacts, the usage ledger | The **owner**: the rows belong to them, as if they had sent the message |
| Claiming a slot, the lease and recording the outcome | The scheduler's system identity (database bookkeeping only; no data plane) |
| The record that the run started and finished | A system actor in the admin audit log (codes and ids only, no e-mail and no text), with `run_as: user` |

Nobody is signed in when a run starts, so it uses the owner's **offline authorization**: the one the owner gave on
**My schedules** (ADR-0026, ADR-0031). The app mints a short-lived token for the owner from it at each run and re-mints once
if the token would not outlive the run. **There is no fallback to the app's service principal and no switch to turn it
back on**; the kill switch for the feature stays `AGENTS_ENABLED`.

If the owner's authorization is missing, expired or revoked, the run fails with `grant_required` and the agent is
**switched off** (the card says it needs authorization; the owner authorizes again and enables it). If the token endpoint
is only unavailable (`grant_unavailable`), the run counts as a transient failure and the next slot tries again. While the
administrator has not configured the integration (`grant_held`) runs are skipped without counting as failures.

#### What it may do

- Create one new chat owned by the owner, titled with the agent's name and the run time.
- Write that chat's messages, tool calls and artifacts.
- Read the owner's selected deck template and image model.
- Call the model and the tools the administrator approved.

#### What it may not do

- Read the owner's other chats: the run starts in a new, empty chat, and cross-chat history search is not used.
- Read or write the owner's memories, or use project context.
- Use the owner's adopted MCP connections that are not listed on the agent: a run has exactly the tools the
  administrator approved.
- Use MCP services whose credential class is `per_user`, `shared` or `unverified`. Only the class `databricks` is
  admitted, and only services in the administrators' MCP catalog.
- Call `web_search` while the organization's tool policy has it off.
- Run a definition other than the approved one, or outlive its approval.

### What data an unattended run can reach

This is the point to read before approving.

`genie_one` and MCP tools of class `databricks` read Unity Catalog data **with the owner's grants**, exactly as if the
owner ran them in chat. A scheduled agent can never see data its owner cannot: a table the owner may not read fails the
tool call as the owner would.

What follows for administrators:

- **Upgrading from 2.0.x changes who the data is read as.** Before, scheduled agents read through the app's service
  principal. An agent that relied on data only the service principal could reach now fails with a clear error
  (`owner_permission_denied` from the tool, or `grant_required` when the owner never authorized). Grant the owner the data,
  or have the owner authorize on **My schedules**, then enable the agent again. Past runs keep `run_as = app_sp` in
  the run history.
- The approval screen lists each tool of the agent and marks the ones that read workspace data. Approve those
  deliberately: they run with the owner's access.
- An agent that only uses `web_search`, `generate_image` or the deck, spreadsheet and document tools does not read
  workspace data.
- The result lands only in the owner's chat. There is no e-mail, webhook or other delivery channel.
- Treat tool output as untrusted: a page or a table can contain text that tries to steer the agent. That is why the
  tool set is fixed at approval and each tool is least-privilege.

AI Prism does not change any grant in the workspace.

### Reference: HTTP API

Owners (`/api/agents`): `GET status`, list, create, get, `PATCH` (needs `revision`; a stale one answers
`409 conflict`), delete, `submit`, `enable`, `disable`, `run`, `runs`, `tool-options` (read-only: the tool kinds and Databricks-managed catalog services an agent may use, with the org tool
policy applied) and `schedule-preview` (read-only: it describes a schedule and lists its next three
occurrences from the same functions the scheduler uses, and touches no record). A record that is not the caller's answers
`404 not_found`, exactly as one that does not exist.

Administrators (`/api/admin/agents`): the review queue with the current hash and the identity of each tool,
`approve` (`expectedHash`, optional `days`), `reject` (`reason`), `revoke`, and `settings` (read and write).

Errors carry a stable code in both `error` and `code`; the interface translates it. Run errors that switch a schedule
off at once: `approval_expired`, `approval_changed`, `grant_required`, `tool_not_admitted`, `model_not_allowed`, `sp_model_denied`,
`sp_no_user_credentials`, `owner_permission_denied`. Three consecutive transient failures (`grant_unavailable`,
`gateway_error`, `timeout`, `lease_lost`, `lease_expired`, `db_error`) also switch it off.
