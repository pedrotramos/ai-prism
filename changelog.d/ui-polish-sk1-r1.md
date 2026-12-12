### Fixed

- **Unity Catalog skills (admin side): complete audit and always-reachable release.** Every change
  detected at the source now produces an audit row, including when the release was already in `changed` and the source changes
  again; `uc_skill.unrelease` now records the source's etag like the other events; `released_by_hash` only stores
  the keyed hash (without `APP_AUDIT_HASH_KEY` it is null, because every user reads the table and an unkeyed hash would be
  reversible by dictionary); and a pinned release remains listed, with "Origem indisponível" or "Não encontrada na
  origem" and the remove action, when the source cannot be read.
