// Builds the production server artifacts (`npm run build:server`, docs/adr/0001-appkit.md):
//
//   server-dist/appkit.mjs  the boot (server/appkit.ts, app.yaml's command), ESM, Node 22, plus its split
//                           chunks server-dist/appkit-*.mjs (our Express app, server/app.ts, is one of them)
//   server-dist/archive-worker.mjs  archive extraction worker_thread entry (server/domains/chat/archive/worker.ts)
//
//   node scripts/build-appkit.mjs [outdir]       (default: server-dist)
//
// Why ESM: AppKit is ESM-only (package.json "type": "module", exports only `import`) and
// requires Node >= 22, so the bundle is ESM with a createRequire banner (some bundled CJS
// packages — @databricks/sdk-experimental, pg, express internals — call require() at runtime).
// The deploy ships no node_modules: everything the server needs is in these files.
//
// Databricks Apps rejects a deploy when ANY app file exceeds 10 MB, so the AppKit side
// is split (esbuild `splitting`): the bundle is code-split (and
// shared code becomes its own chunk). Chunks sit flat in server-dist/ (not in a
// subfolder) because app.ts and db/migrate.js resolve client/dist and the
// migrations relative to their own file. tests/appkit-boot.test.mjs gates every file.
import { build } from 'esbuild'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const stub = path.join(root, 'scripts/appkit/stubs')

// The chart rasterizer (server/chartRaster.ts, charts CH8) loads @resvg/resvg-wasm's .wasm at runtime; the deploy ships no node_modules, so the
// build copies it next to the bundle under this name. The fonts it draws with are the committed shared/chart/fonts, found next to server-dist.
export const RASTER_ASSETS_BUILD = {
  wasmName: 'resvg_bg.wasm',
  wasmSource: createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'),
}

// server/version.js: the deploy ships server-dist/ without package.json, so the
// app version is stamped into the bundles.
const VERSION_DEFINE = {
  __AI_PRISM_VERSION__: JSON.stringify(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version),
}

// The slide render host (server/slideRender/chromiumHost.ts) loads these at runtime from node_modules, which Apps
// installs from package.json: the browser binary (tens of MB, read from the package's bin/ folder) cannot live in a bundle.
const RENDER_HOST_EXTERNALS = ['playwright-core', '@sparticuz/chromium']

function buildAppkit(outdir) {
  return build({
    entryPoints: { appkit: path.join(root, 'server/appkit.ts') },
    outdir,
    outExtension: { '.js': '.mjs' },
    splitting: true,
    chunkNames: 'appkit-[name]-[hash]',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    minify: true,
    logLevel: 'warning',
    define: VERSION_DEFINE,
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
    // Dev/codegen-only packages that AppKit imports statically. Replaced by throwing
    // stubs so the production bundle links without node_modules (deploy ships none).
    alias: {
      vite: path.join(stub, 'vite.mjs'),
      '@ast-grep/napi': path.join(stub, 'native-dev.mjs'),
      '@babel/core': path.join(stub, 'native-dev.mjs'),
      fsevents: path.join(stub, 'native-dev.mjs'),
    },
    // Optional native accelerators: pg/ws probe for them inside try/catch at runtime.
    // @mlflow/core: optional peer that AppKit >= 0.77 imports dynamically from its agents
    // plugin (not used here); left unresolved instead of failing the bundle.
    external: ['pg-native', 'bufferutil', 'utf-8-validate', '@opentelemetry/winston-transport', '@mlflow/core', '@mlflow/core/*', ...RENDER_HOST_EXTERNALS],
  })
}

// server-dist/archive-worker.mjs: the archive extraction worker (server/domains/chat/archive/worker.ts). A
// worker_thread loads a FILE, so it cannot live inside a chunk; it is one self-contained ESM
// file (no splitting) beside the chunks. The pool (server/domains/chat/archive/pool.ts) finds it next to
// itself. Same aliases/externals as the AppKit bundle: it pulls pdf-parse, mammoth, xlsx, jszip.
function buildArchiveWorker(outdir) {
  return build({
    entryPoints: { 'archive-worker': path.join(root, 'server/domains/chat/archive/worker.ts') },
    outdir,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    minify: true,
    logLevel: 'warning',
    define: VERSION_DEFINE,
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
    external: ['pg-native', 'bufferutil', 'utf-8-validate', ...RENDER_HOST_EXTERNALS],
  })
}

const isChunk = (f) => /^appkit-.+\.mjs$/.test(f)

// The build empties its output folder, so the folder is checked first (a mistyped `node scripts/build-appkit.mjs .` or an outdir that is a
// symlink to somewhere else must delete nothing). Allowed: the repo's own server-dist (or a folder under it), and any other folder that
// is new, empty or carries the marker a previous build left (the tests build into temp folders). Refused: a symlink, the repo root or a
// parent of it, the filesystem root, $HOME, and any other non-empty folder the build did not create.
export const BUILD_MARKER = '.ai-prism-build-output'
export function resolveOutdir(outdir) {
  const abs = path.resolve(outdir)
  if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) throw new Error(`build-server: refusing the output path ${abs}: it is a symlink`)
  const parent = path.dirname(abs)
  const real = path.join(existsSync(parent) ? realpathSync(parent) : parent, path.basename(abs))
  const realRoot = realpathSync(root)
  const repoDist = path.join(realRoot, 'server-dist')
  const inRepoDist = real === repoDist || real.startsWith(repoDist + path.sep)
  const home = (() => { try { return realpathSync(homedir()) } catch { return homedir() } })()
  const protectedDirs = [path.parse(real).root, home, realRoot]
  if (protectedDirs.includes(real) || realRoot.startsWith(real + path.sep)) throw new Error(`build-server: refusing the output folder ${real}: it is the repo root, $HOME or a parent of them`)
  if (!inRepoDist) {
    const present = existsSync(real)
    if (present && readdirSync(real).length > 0 && !existsSync(path.join(real, BUILD_MARKER))) {
      throw new Error(`build-server: refusing the output folder ${real}: it is not empty, not inside ${repoDist} and not a previous build output (no ${BUILD_MARKER})`)
    }
  }
  return { real, inRepoDist }
}

/** Writes appkit.mjs, its chunks, archive-worker.mjs and the wasm into `outdir`; returns { file: bytes }. */
export async function buildServer({ outdir: requested = path.join(root, 'server-dist') } = {}) {
  const { real: outdir, inRepoDist } = resolveOutdir(requested)
  mkdirSync(outdir, { recursive: true })
  if (!inRepoDist) writeFileSync(path.join(outdir, BUILD_MARKER), 'created by scripts/build-appkit.mjs; its files are replaced on every build\n')
  // Start from a clean output: chunk names are content-hashed (the previous build's would pile up), and an upgraded install
  // may still hold files this build no longer produces (index.cjs, legacy.cjs, legacy-vendor-*.cjs of the removed legacy boot).
  // deploy.sh syncs every server-dist/** file, so anything left over would ship. Only files are removed (the output is flat).
  for (const e of readdirSync(outdir, { withFileTypes: true })) if (e.isFile() && e.name !== BUILD_MARKER) rmSync(path.join(outdir, e.name))
  await Promise.all([buildAppkit(outdir), buildArchiveWorker(outdir)])
  copyFileSync(RASTER_ASSETS_BUILD.wasmSource, path.join(outdir, RASTER_ASSETS_BUILD.wasmName))
  const sizes = {}
  for (const f of readdirSync(outdir).sort()) if (f !== BUILD_MARKER) sizes[f] = statSync(path.join(outdir, f)).size
  return sizes
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const outdir = path.resolve(root, process.argv[2] || 'server-dist')
  const sizes = await buildServer({ outdir })
  const mb = (n) => `${(n / 1e6).toFixed(2)} MB`
  const total = Object.values(sizes).reduce((a, b) => a + b, 0)
  const chunks = Object.keys(sizes).filter(isChunk)
  for (const [f, n] of Object.entries(sizes)) if (!isChunk(f)) console.log(`[build-server] ${path.relative(root, path.join(outdir, f))} ${n < 1e6 ? `${n} B` : mb(n)}`)
  const largest = Object.entries(sizes).sort((a, b) => b[1] - a[1])[0]
  console.log(`[build-server] ${chunks.length} appkit-*.mjs chunks, ${mb(chunks.reduce((a, f) => a + sizes[f], 0))}`)
  console.log(`[build-server] largest file ${largest[0]} ${mb(largest[1])} (Apps limit: 10 MB per file); total ${mb(total)}`)
}
