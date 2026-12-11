### Added

- **Share conversations and artifacts as a copy (snapshot) from the UI.** A "Compartilhar" button in the conversation
  header, on the cards of the Artifacts tab, and in the deck, spreadsheet, and document studios opens the sharing
  dialog: copy mode (the default, always read-only, with an icon explaining copy versus live; "ao vivo" appears
  disabled, "em breve"), search for people and groups, the expiry (7, 30, or 90 days), and the list of data
  sources that must be confirmed before sharing. In a conversation with more than one person, the dialog warns
  that the copy includes who sent each message. The management panel lists the shares, adds and removes people,
  changes the expiry, and revokes (owner only).
- **Opening a received copy: `#/s/<token>`.** The view is read-only, shows who shared it and when it expires,
  and offers "Fazer minha cópia". Any failure (nonexistent, expired, or revoked link, or one from someone who is not a
  recipient) shows the same "não está mais disponível" screen.
- **Artifacts tab: "Compartilhados comigo" and "Compartilhados por mim".** Each card shows the mode and your role. When deleting
  an artifact, the confirmation counts the shared conversation copies that remain with it
  (`GET /api/artifacts/:kind/:id/chat-snapshots`).
- **Sharing card in the admin panel.** It lists the active shares (metadata only: type, mode, who created it,
  dates, and number of people, never title, link, or content) and allows revoking
  (`GET /api/admin/shares`, `DELETE /api/admin/shares/:id`, audited as `share.revoke` with `by: admin`).
- **Whoever created a project conversation sees and revokes the copy a project manager made of it**, and only
  that (does not change expiry or people).
- **Migration `0029_share_owner_admin` (DDL, no data).** Two policies for the conversation creator, two
  SECURITY DEFINER functions for the administrator (`aip_admin_list_shares`, `aip_admin_revoke_share`; there is
  no admin policy on `shares`), and the narrower `aips_share_guard`. The audit policy
  `aipa_share_audit_insert` gains a single branch: the conversation creator records only their own
  `share.revoke` of the manager's copy, no other `share.*` action. Rollback:
  `node scripts/migrate.mjs down --to 28` undoes only 0029.

### Changed

- `GET /api/shares/preview` returns `authorCount`; `GET /api/shares` marks with `sourceOwnerOnly` a share made
  by someone else over a conversation of yours. `GET /api/artifacts` accepts the scopes `shared_with_me` and
  `shared_by_me`.
- The error codes of the shares (`ephemeral_chat`, `copy_disabled`, `too_many_recipients`, `image_unavailable`,
  `scim_unavailable` with `Retry-After`, and the rest) have text in pt-BR, en, and es.
