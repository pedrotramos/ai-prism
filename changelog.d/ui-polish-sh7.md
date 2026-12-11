### Added

- **Live sharing of conversations and artifacts, server side (migration `0030_live_sharing`).**
  With `sharing.live` turned on by the admin (still off by default), whoever created a conversation or an
  artifact can share it live with people or groups in the roles `view`, `edit` and `manage`
  (`sharing.maxRole` caps all of them, in the database and in the routes). `view` reads; `edit` sends new turns
  (`/api/chat`, `/continue`) and saves or edits artifacts with AI, always with the token of whoever does it, on
  their cost lines; `manage` also rewrites history (regenerate, edit prompt, variants,
  compact), changes title, system prompt, model and tools, and adds people up to `manage`. Only the
  owner deletes the conversation or artifact. Someone with `view` gets `403 share_read_only` before the stream
  opens (chat, continue and regenerate), and someone who cannot see the conversation gets 404. The database enforces the same: UPDATE
  of rank 2 on `chat_sessions` and on the messages the person sent themselves, and a per-rank column list in
  `aipj_session_guard` (edit: `updated_at`, `chart_candidates`; manage adds title, prompt,
  model and tools; only the creator changes `user_email`, `project_id`, `ephemeral`, `embedding`). A live-shared
  artifact requires the base revision on save (`428 revision_required`), and someone who receives
  only the artifact opens and edits it without access to the conversation. "Fazer minha cópia" also works in live mode
  (it builds the copy under the copier's RLS). Attaching to a project a conversation with a valid live share
  is `409 live_shared`. `GET /api/sessions/:id` carries `share`. `server/routeClassification.ts`
  lists every route that reaches a conversation or artifact, and a test fails if a new route is not
  in it. Documented residue: the turn lock (`server/turnLock.ts`) lives only in the process.

### Deploy notes

- Migration `0030_live_sharing` (DDL only). The `down` restores the functions and the guard from 0027 and does not delete
  data; turn off `sharing.live` before rolling back.
