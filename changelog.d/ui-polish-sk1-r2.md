### Fixed

- **Unity Catalog skills: an active release never disappears from the administrator screen.** When the source of a released
  skill is no longer in the configured list, the release stays listed, grouped by source, with the notice
  "Source removed from the configuration", the state "Origem indisponível" and the action to remove the release (which never needs
  the source). Removing a source from the list is allowed even with active releases: the pinned copy stays in use until the
  administrator removes it.
