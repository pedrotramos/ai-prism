### Fixed

- **The smoke (`npm run smoke`, CI gate G-smoke and post-deploy smoke) reads the turn stream again.** Since the stream started
  numbering events (`id:` in the same block as `data:`), `scripts/smoke.mjs` and `scripts/load-test.mjs` dropped every frame and the
  "chat turn" check failed with "stream sem evento meta com sessionId". Both scripts now read the block through the shared reader
  (`shared/sse.ts`), and `server/smoke.script.test.ts` runs the smoke against the real server and the fake gateway inside the test suite.
