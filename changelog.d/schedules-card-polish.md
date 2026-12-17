### Fixed

- **Schedules admin card: the key store block says the right thing**: the sentence for "privilege model 1.0" no longer claims a secret scope when the keys are in the app-owned schema (Unity Catalog); it now depends on the backend. The extra ACL entries of an exposed scope are listed (names or ids, never key material) beside the action to remove them once. A secret scope also gets one quiet line that workspace admins can read it and where the audit query is.
- **Schedules admin panel: a slow key-store check is no longer a silent green**: when the check has not answered in time the panel shows a neutral "still checking the key store" note instead of "ready".
- The audit link on the key store card points at the "Audit" section of `docs/schedules.md` (a heading that exists), and a test keeps every docs link's anchor in step with its heading.
