### Changed

- **The server entry points are TypeScript**: `server/index.js` and `server/appkit.js` are now `server/index.ts` and `server/appkit.ts`, and the 25 `server/routes/*.js` re-export shims are gone. Anything that started the server with `node server/index.js` (local scripts, CI) uses `node server/index.ts` now; the deployed bundle and every URL are unchanged.
- **Boot log**: one new line, `runtime {"node":…,"otelVars":[…]}`, with the Node version and the names (never the values) of the `OTEL_*` variables the process received.
