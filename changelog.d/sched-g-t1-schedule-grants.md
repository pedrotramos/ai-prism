### Added

- **Offline grant storage for scheduled tasks** (no route or screen yet): migration `0055_schedule_grants` adds `schedule_grants`, one row per user who will confirm a schedule, holding that user's OAuth refresh token as an AES-256-GCM envelope. The database itself refuses anything that is not an envelope (size and format-byte CHECKs), the row is owner-only under FORCE row-level security (another user and an admin see 0 rows), and the encryption binds the owner and the integration's client id hash, so a ciphertext copied to another row does not open (`server/db/scheduleGrants.ts`).
- **`AI_PRISM_TOKEN_KEYS` key ring** (`server/tokenKeys.ts`): `k1:<base64 of 32 bytes>,k0:<base64 of 32 bytes>`. The first key encrypts and every key decrypts, so a key is rotated by putting the new one first; each row is re-encrypted by its next write. A malformed ring is refused without echoing any of it, and nothing in the new code logs a token, a key or an envelope.

### Deploy notes

- Migration `0055_schedule_grants` is additive (one new table); its down file drops it, and any stored refresh token with it. The RLS policy total goes from 246 to 247. `AI_PRISM_TOKEN_KEYS` is not read by anything yet; it becomes required when the offline grant ships.
