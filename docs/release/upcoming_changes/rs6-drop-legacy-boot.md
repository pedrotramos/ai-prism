### Removed

- **The `APPKIT_BOOT=0` legacy boot**: `server/boot.cjs` (the `server-dist/index.cjs` launcher), the `legacy.cjs` and `legacy-vendor-*` bundles, the plain-boot listener and its SIGTERM handler, and the `APPKIT_BOOT` switch are gone. `server/index.ts` is now `server/app.ts` and exports `buildApp()` (it never listens); `server/appkit.ts` is the only entry, and its `turnDrain` plugin is the only SIGTERM owner. `server-dist` shrinks by about 8.8 MB.

### Changed

- **Rollback is a redeploy of the previous release**: `app.yaml` and `databricks.yml` now run `node server-dist/appkit.mjs` (also `npm start`; `npm run dev` runs `node --watch server/appkit.ts`), and `docs/operations.md` §6.2 says to redeploy the previous 2.0.x tag or zip. ADR 0001 has an amendment with the live validation evidence. The boot gate's env var is now `BOOT_GATE_DIST` (was `APPKIT_BOOT_DIST`).
