### Security

- **A design system's logos and assets change only for whoever can edit it.** Each write route for assets and logo marks
  (`PATCH /api/deck-templates/:id/logos`, `PATCH /api/deck-templates/:id`, `DELETE /api/deck-templates/:id`) checks the
  owner on the server and responds 403 to anyone else, without changing the row; the existing rule still holds: the owner
  edits their own design system and, on a global design system, so does an app administrator. Anyone who cannot edit sees
  the logos read-only, without the controls to mark, set variant, label and unmark. Route tests cover owner 200 and
  non-owner 403 (including another person's design system id).

### Added

- **Several global design systems and a default chosen by the admin.** An administrator can share as many design
  systems as they like with everyone and mark one of them (the star in the design system bar, only for global ones) as the default for
  anyone who has not yet chosen one; the person's own choice always wins. The default is stored in `app_settings`
  (`default_deck_template_id`), is audited (`template.default`) and only the admin changes it (403 for everyone else, 400 if it is not a global
  design system). If the default is deleted or becomes personal again, it stops applying and everyone falls back to the first global one,
  never being left without a design system. In Settings, the label for global ones now says "Compartilhado com todos" (previously
  "Padrão da organização", which made no sense with several) and the default appears as "Padrão dos usuários".

- **The owner of a global design system can still edit it.** Whoever created a design system shared with everyone (and
  is no longer an administrator) now edits logos, assets and the design system itself, and can delete it: the list, the queries and
  the database row policies (migration `0024_ds_owner_edits_global`) follow the same rule, owner or administrator. Only an
  administrator changes a design system's scope.
- **Default without stale state.** Assigning the default and making the design system personal (or deleting it) at the same time no longer
  leaves a phantom default that took effect again on re-sharing: the two operations serialize on the design system
  row.

- **Deleting the default design system always clears and audits the default, and assign × delete no longer deadlocks.** Previously, only
  deletion by an administrator cleared the default; now the owner's deletion (non-administrator) of a global design system
  also clears it and records the audit. Assigning, making personal and deleting follow a single lock order (first the
  `app_settings` row, then the design system's), so concurrent operations serialize instead of failing with a 500.
