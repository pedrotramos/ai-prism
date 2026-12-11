### Added

- **Artifacts tab.** All presentations, spreadsheets, documents and images from your chats and your projects in one place
  (`#/artifacts`, "Artefatos" entry in the sidebar), newest to oldest, with a type filter, title
  search, "Meus" and "Projetos", "Carregar mais" and loading, empty and error states. Opening an artifact leads to the chat that
  created it and, for presentation, spreadsheet and document, to the studio. An artifact's owner is whoever created the source chat
  (D83): for everyone else, the artifact shows "de <nome>" and offers no delete. In en, pt-BR and es; keyboard and screen reader covered.
- **`GET /api/artifacts` and `DELETE /api/artifacts/:kind/:id`.** The list uses a keyset cursor (date, type and id) and does not
  select the content, only metadata. Only the owner (who created the source chat) deletes, including an artifact another member
  created in that chat (403 `not_owner` for someone who can only read; 404 for what is not yours). An image's file leaves the Volume after deletion.

### Security

- **Each artifact deletion writes `artifact.delete` to `admin_audit` through a database trigger**, in the same transaction, with no
  title or email: the row only exists if the deletion happened, and the app role cannot write it on its own
  (the INSERT policy only admits the row coming from inside the trigger). The actor is always derived from `app.user_email` by the database (unkeyed hash); no value sent by the caller reaches the audit. Migration `0026_artifact_audit` also adds
  `aips_session_owner_delete` and the restrictive gate `aips_owner_delete_gate` (only the chat creator deletes, even with SQL from the app role); the `down` removes everything and does not touch data.

### Deploy notes

- New migration `0026_artifact_audit` (DDL only). Rollback now includes it ("desfaz todas as migrações acima de N, da mais
  nova para a mais antiga"); see `docs/operations.md` §6.
