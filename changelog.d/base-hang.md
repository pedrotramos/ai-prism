### Fixed

- **CI shard 4/4 no longer hangs until the 15 min limit.** `server/ucSkills/user.turn.test.ts` assumed some earlier file
  had already migrated the `ai_prism` database; in a shard where it runs first, the `before`'s `DELETE` failed and the `after`
  waited forever for the `close` of a server that never started. The test now migrates the database on its own and the `after`
  does not wait for a nonexistent server. When the shard limit is exceeded, `tests/run.mjs` now names the file that was running.
