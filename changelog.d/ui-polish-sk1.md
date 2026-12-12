### Added

- **Unity Catalog skills, administrator side.** In Settings > Skills, the administrator now registers
  sources (a Unity Catalog `catalog.schema` schema or a volume folder), sees each skill with its state
  (new, released, changed at source), releases a skill, reviews the diff when the source changes and removes the release.
  Releasing copies the `SKILL.md` to Lakebase with its sha256: the model is never guided by the live source, and a
  change at the source only takes effect after the administrator reviews and releases again. Only Markdown is read (the `scripts/`
  folder is ignored, body up to 20,000 characters). Reading uses the Files API with the administrator's own
  token (the user's token does not reach the skills metadata API); etag and description come from the service
  principal when the API answers, otherwise from the frontmatter. When the API returns 404, the tab says the preview
  is off or the schema does not exist, without choosing one of the two. Migration `0025_uc_skills`; audit
  `uc_skills.sources`, `uc_skill.release|rerelease|unrelease|changed`. The bundle now asks for the `files` scope
  (each user consents again once). The user side (modes, `/` menu, router) comes in another delivery.
