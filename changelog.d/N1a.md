### Added

- **Project instructions and files reach the turn** (`server/projectContext.js`, ADR 0013). Until now a project's
  instructions (up to 20.000 characters) and files were stored, but no turn read them. Now every turn of a project
  conversation, in `/api/chat`, `/continue` and `/regenerate`, carries the instructions in full and the files in upload
  order, up to `PROJECT_CONTEXT_FILES_MAX_TOKENS` tokens (default 32.000; `0` turns files off). The first file that does
  not fit is included in part if at least 1.000 tokens remain; the ones that were not read are named to the model. It
  enters through the context provider registry (without touching `server/turn.js` or `server/llm.js`), with the read done
  as the asker (RLS): members, directly or through a group, get the same context; non-members and the app admin get
  nothing. The output is byte-for-byte identical for an unchanged project (prompt cache) and the read has a 1,5 s limit:
  if slow or failing, the turn proceeds without the project.
- **`GET /api/projects`** returns `{ projects, limits }` with the real limits (name, description, instructions, size and
  number of files, extracted characters, context budget, accepted extensions).
- **`GET /api/projects/:id/files`** reports, per file, `context` (`full` | `partial` | `excluded`), `context_tokens`,
  `extracted_chars` and `truncated_at_upload`, and the totals in `context`, using the same selection the turn uses.
- **Per-message authorship** (migration `0009_project_context`, ADR 0014): `chat_messages.sent_by`, stamped by a trigger
  from the transaction's identity (the client cannot forge it); API messages carry `sent_by` (null on old ones). The
  `project_files.context_tokens` column stores the count made at upload (old files are counted in the database, on read,
  without bringing the text to the app and without writing anything: `project_files` has no UPDATE policy on purpose).
- **Context read also limited in the database**: the transaction runs with `SET LOCAL statement_timeout` just below the
  provider's 1,5 s limit, so Postgres cancels the slow query and the connection returns to the pool (before, it only
  stopped waiting and the connection stayed busy for up to 60 s). Only the text of the files that the selection reads is
  fetched; with budget 0 no text is transferred.
