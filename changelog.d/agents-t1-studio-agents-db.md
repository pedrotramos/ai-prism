### Added
- Database layer for Studio agents: private by default, shared with named users or groups as editor or run-only, immutable published versions, per-runner run history, and admin-approved sharing with every workspace or account user (migrations 0043 and 0044).

### Security
- Studio agent sharing: the share request and withdraw audit rows are written by the database from the real state transition (no direct insert), the reviewer of an admin decision is the authenticated admin (not a caller argument), and run steps accept metadata keys only.
