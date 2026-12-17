### Added

- **A secret-scope key backend for schedules on old metastores** (design D-7'): when Unity Catalog secrets cannot be used (the metastore is on privilege model 1.0, where `CREATE SECRET` cannot be granted), the schedule token key ring lives in a workspace secret scope that the app's service principal creates and owns itself (`server/secretScopes.ts`, `server/keyStores.ts`). The deploy chooses the backend (`SCHEDULES_KEY_STORE=uc|secret_scope`, `SCHEDULES_KEY_SCOPE`); the app never switches on its own. Zero recurring operations still hold: the app rotates the keys in either backend, creates the scope under the leader's lock, and checks the scope's ACL before every key it creates: unless it is exactly the app SP with MANAGE, nothing new is created or sealed (`key_store_exposed`), decryption of stored grants goes on, and the app never removes anybody's ACL. Keys in a scope get a new unique name on every create (a scope's `put` overwrites), so two racing leaders never overwrite a live key; orphans are adopted or deleted.
- **Migration `0057_schedule_token_keys_backend`**: each key row records its backend and address (`backend`, `store_ref`) and a definer function `aip_token_key_refs()` returns them (addresses, never key material). The configured backend encrypts, every recorded key decrypts, and a backend switch is one forced rotation that drains the old keys through the existing fence and carrier checks; an emptied scope is deleted. A key that cannot be read costs only itself (its grants wait with `key_unavailable`; the admin view lists it). The down migration refuses while any key is stored in a scope.
- The admin view gets a `keyStore` block (backend, location, reason, keys draining, warnings, extra principals on an exposed scope).

### Changed

- **The env key ring `AI_PRISM_TOKEN_KEYS` is gone.** Nothing reads it; `SCHEDULES_KEY_STORE=secret_scope` now means the app-owned scope. A release that still read the env ring and finds it unset fails closed (schedules disabled). "Rotacionar chave agora" and the scheduled rotation now also work on the scope backend (the `uc`-only gates are removed).

### Deploy notes

- Migration `0057_schedule_token_keys_backend` is additive (two columns, one function, two CHECKs; no policy: the RLS total stays 252). Its down file drops them and refuses while any key is stored in a secret scope.
- The workspace secret scope needs the app SP to be allowed to create scopes (design probe P2); on a non-Premium workspace the scope may carry the `users` ACL, which the app treats as exposed (fail closed).
