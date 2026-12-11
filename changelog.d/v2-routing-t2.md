### Added

- **Smart model routing policy (administrator API).** Admins can define which chat model serves the Complex,
  Balanced and Fast tasks, and the mode (off, shadow or on), via `GET`/`PUT /api/admin/model-routing`.
  Writing is restricted to administrators, validated (mode, enabled model, image model rejected, three tiers
  required to turn on), audited in the same transaction and takes effect within 30 s. With no configuration, the mode is "sombra" (nothing changes for
  people). `MODEL_ROUTER=off` turns everything off. `GET /api/models` now reports `routing` (available only with the mode on
  and all three tiers on enabled models). The router's model choice arrives in later PRs.
