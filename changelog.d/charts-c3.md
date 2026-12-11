### Added

- **Map geometry, offline and inside the app itself.** Countries (Natural Earth 1:110m, public domain), the 27 states and the
  5.570 municipalities (IBGE, CC BY 4.0) are simplified and projected at generation time (`node scripts/geo/build-geo.mjs`) and
  are versioned in `shared/geo/data` (files with a hash in the name, `manifest.json` and `NOTICE` with license and attribution
  «Fonte: IBGE»). The world uses Equal Earth and Brazil uses an equal-area conic, so the colored area of a
  choropleth map stays honest. Rerunning the script with the same sources produces the same bytes.
- **`GET /api/geo/:file`** serves those files on the same domain (no tiles or CDN): only names listed in the manifest
  respond, everything else is 404; hashed files go out with `Cache-Control: public, immutable`.

### Deploy notes

- No migration. `d3-geo` (ISC) enters as a runtime dependency and `mapshaper` as a devDependency (generation only). The
  `package-lock.json` was rewritten to point to `registry.npmjs.org` (the `integrity` hashes did not change).

### Security

- **`GET /api/geo/:file` does not follow symbolic links or leave the data folder.** A name listed in the manifest that is a
  symbolic link, that resolves outside `shared/geo/data` or that is not a regular file answers 404, and the size is
  checked before reading any byte (2 MiB cap per file; at most 8 MiB in memory, evicting the least recently used).
