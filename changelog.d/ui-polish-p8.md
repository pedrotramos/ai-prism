### Fixed

- **The project Members card no longer breaks in narrow panels.** The email/group field takes the
  remaining width (it used to shrink to ~26 px and the Add button leaked out of the card); the
  controls wrap onto a second line and nothing overflows the card at 1024, 1440 and 390 px. In the
  list, name and type share a line, with role and actions aligned to the right. The sole owner sees
  "Sair do projeto" disabled, with the reason in the tooltip (the server already refused with 409).
  Only the interface changed; the sharing semantics are the same.
