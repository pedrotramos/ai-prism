### Fixed

- **The share sweep no longer competes for the lock with the agent scheduler.** Both used the
  same advisory lock key (`0x41505234`), so one skipped the other when they coincided. The sweep now
  uses `0x41505235` ("APR5"). All of the server's advisory lock keys now live in `server/lockKeys.ts`
  (values unchanged); a test checks that they are distinct and that no other file in `server/` takes an
  advisory lock with a literal, local constant or expression.
