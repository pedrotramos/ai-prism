### Security

- **Project hardening before any sharing of chats and artifacts (D84; migration
  `0020_sharing_hardening`).** Adding a member to a project declassifies, for that member, the data another
  member fetched with their own token (Unity Catalog only audits the first person's query). Now: moving a
  conversation into a project first lists the data sources it contains (`GET /api/shares/preview`: types,
  names and counts, never rows) and requires the confirmation "I understand that everyone in the project will see
  this data" (409 `acknowledgment_required` without `acknowledge: true`); raw tool results
  (`arguments` and `result`) only go back to whoever ran the turn, unless the admin enables
  `sharing.sharedToolPayloads = 'all'`; the Genie conversation becomes per (session, space, user), so one
  member's turn never continues another member's Genie conversation with their own token (an old row belongs to
  the conversation's creator); a member's principal is validated in SCIM with the token of whoever adds them (400
  `invalid_recipient`; SCIM down = 503 `scim_unavailable`, fail closed; a token without permission to
  filter SCIM = accepted as "not verified"); adding, changing and removing a member and moving or detaching a
  conversation write `project.member_add|member_role|member_remove|session_attach|session_detach` to
  `admin_audit` (no email or content); and the `app_settings['sharing']` key (`PUT /api/admin/settings`,
  `{ sharing: { projects: 'off' } }`) rejects new members and new conversations in projects with 403
  `sharing_disabled`, without removing existing ones. Review r1: the same
  "author only" criterion applies to the View and the MCP Apps context (403 `payload_author_only`), to the recap sent
  to the model (always emitted: "executed by another participant") and to compaction (a shared conversation's
  summary carries no arguments or results); the audit policy (`aipa_project_audit_insert`) only accepts
  `project:<id>` of a project the writer is a member of, with `details` up to 2 KB; SCIM validation repeats the
  exact query with the app's service principal when the user's token is denied; the disclosure counts all
  variants of a response; a compaction summary made while the conversation was still personal (it carries the owner's raw results) is no longer read, as a divider or in the model replay, once the conversation enters a project (`chat_compactions.payload_free`; the next compaction is payload-free); and `app_settings['sharing']` gains `allowCopy` (default on). Threat model (TB9)
  updated in EN, pt-BR and es.

### Added

- **Indexes for the future artifacts tab and Genie context columns (migration `0020`).** Indexes
  `(user_email, updated_at DESC)` on presentations, spreadsheets and documents and `(user_email, created_at DESC)`
  on images; `seed_chars` and `seed_source` in `chat_genie_conversations`, not yet used.

### Deploy notes

- **Migration `0020` has a conditional rollback.** The `down` restores the `(session_id, space_id)` key on
  `chat_genie_conversations` and refuses to run while any conversation has rows from several users
  for the same space. `node scripts/migrate.mjs down --to 19 --yes` reverts **all** migrations above 19, from
  newest to oldest, each in its own transaction (currently `0024`, `0021` and `0020`), and the newer ones are
  reverted before the runner reaches `0020`: check beforehand, with the runbook's read-only query, that there are no
  duplicate rows and, if there are, run `node scripts/migrate.mjs dedupe-genie-conversations` (as owner, outside
  business hours; it keeps one row per conversation and space, the creator's first, and prints only counts). If the `down` stops
  at `0020`, run `node scripts/migrate.mjs up` to reapply the newer ones and start over (`docs/operations.md`,
  §6.4). `project.*` rows already written to `admin_audit` stay (the table is append-only).
