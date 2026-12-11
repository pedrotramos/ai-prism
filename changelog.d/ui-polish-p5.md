### Added

- **Administrators can remove models from the catalog (item 9).** In a model's panel, under Settings → Models, the "Remover"
  button opens a confirmation that says what happens: a model added by the administrator is deleted; a built-in (curated)
  model cannot be deleted, so it is hidden and reappears under "Modelos removidos", from where "Restaurar" returns it to the list of
  models that can be added (without re-enabling it). Users stop seeing the model immediately; chats, agents and the model
  preference that still cite the id stay on the app's default model, and usage history and budgets are not changed. The routes
  `DELETE /api/admin/model-endpoints/:id` and `POST /api/admin/model-endpoints/:id/restore` are administrator-only (403 for
  everyone else) and enter the audit trail (`model_endpoints.remove` / `model_endpoints.restore`). Migration `0019_model_removed`
  (column `model_catalog_overrides.removed`, DDL only and idempotent; the rollback removes it).

- **A removed model is never offered or sent (fix round).** Scheduled agents whose model was removed now run
  on the app's default model (like chats), instead of failing with `model_not_allowed`; deck editing refreshes the catalog before
  resolving the model; and, if the administrator removes all curated defaults, the picker falls back to the remaining curated ones (previous
  generation), never to a removed id. Removing the last chat model from the catalog is refused (409 `last_model`).

- **Removing the last chat model is safe even with two administrators at the same time.** The check "o catálogo ainda
  oferece um modelo de chat" now runs inside the removal's own transaction, under a transactional advisory lock that
  serializes removals: of two simultaneous removals of the last two models, one completes and the other gets 409 `last_model`.

- **Disabling a model also respects the "último modelo de chat" rule.** Turning a model off (PUT `enabled:false`) now uses the same transactional lock
  and the same check as remove/hide: a disable that happens at the same time as a removal no longer leaves the chat picker
  empty (the second operation gets 409 `last_model`). The concurrency tests undo everything they write, including the audit rows.
