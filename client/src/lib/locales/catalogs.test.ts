// Guards for the per-domain UI catalogs (locales/<lang>/<domain>.ts, merged by
// locales/index.ts).
//
// 1. Snapshot: every key resolves to the exact string recorded in
//    __snapshots__/<domain>.json, so a refactor of the catalog layout can never
//    change, drop or add copy without the diff showing up in review. When you add
//    or change strings on purpose, regenerate the snapshots and commit them with
//    the change:
//      UPDATE_LOCALE_SNAPSHOTS=1 node --test client/src/lib/locales/catalogs.test.ts
// 2. Parity: pt, en and es carry the same key set, domain by domain, so no
//    language silently falls back to another one.
// 3. Partition: a key namespace (the part before the first '.') lives in exactly
//    one domain file, so two domain files can never define the same key and the
//    merge order in index.js cannot matter.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const LANGS = ['pt', 'en', 'es']
const DOMAINS = ['common', 'composer', 'message', 'sidebar', 'welcome', 'settings', 'admin', 'studios', 'errors', 'projects', 'agents', 'mcpApps', 'oauthConnection', 'observability', 'agentsHub', 'schedules']
type Catalog = Record<string, string>
// the locale index as the tests walk it: language and domain are runtime strings
interface LocaleIndex {
  LAZY_DOMAINS: string[]
  LAZY_PARTS: Record<string, Record<string, Record<string, string>>>
  DOMAINS: string[]
  PARTS: Record<string, Record<string, Catalog>>
  default: Record<string, Catalog>
}
const snapshotUrl = (domain: string) => new URL(`./__snapshots__/${domain}.json`, import.meta.url)
const UPDATE = process.env.UPDATE_LOCALE_SNAPSHOTS === '1'

// The eager domains (index.ts) plus the ones that ship with a lazy chunk (lazy.ts): both are held to the same snapshot, parity and namespace rules.
// The lazy ones must NOT be in index.ts: a static import there puts their strings back in the main bundle.
const loadIndex = async () => {
  const idx = (await import('./index.ts')) as unknown as LocaleIndex & Record<string, Catalog>
  const lazy = (await import('./lazy.ts')) as unknown as { LAZY_DOMAINS: string[]; LAZY_PARTS: Record<string, Record<string, Catalog>> }
  return { ...idx, default: idx.default, DOMAINS: idx.DOMAINS, PARTS: idx.PARTS, LAZY_DOMAINS: lazy.LAZY_DOMAINS, LAZY_PARTS: lazy.LAZY_PARTS } as typeof idx & { LAZY_DOMAINS: string[]; LAZY_PARTS: Record<string, Record<string, Catalog>> }
}

function sorted(obj: Catalog): Catalog {
  const out: Catalog = {}
  for (const k of Object.keys(obj).sort()) out[k] = obj[k] as string
  return out
}

function readSnapshot(domain: string): Record<string, Catalog> {
  return JSON.parse(readFileSync(fileURLToPath(snapshotUrl(domain)), 'utf8'))
}

test('index.js exposes the sixteen domains for each language', async () => {
  const { DOMAINS: exported, PARTS } = await loadIndex()
  assert.deepEqual(exported, DOMAINS)
  for (const lang of LANGS) assert.deepEqual(Object.keys(PARTS[lang]!), DOMAINS, lang)
})

test('each domain file matches its snapshot, in every language', async () => {
  const { PARTS, LAZY_PARTS, LAZY_DOMAINS } = await loadIndex()
  for (const domain of [...DOMAINS, ...LAZY_DOMAINS]) {
    const actual: Record<string, Catalog> = {}
    for (const lang of LANGS) actual[lang] = sorted((PARTS[lang]![domain] ?? LAZY_PARTS[lang]![domain])!)
    if (UPDATE) {
      writeFileSync(fileURLToPath(snapshotUrl(domain)), JSON.stringify(actual, null, 2) + '\n')
      continue
    }
    assert.deepEqual(actual, readSnapshot(domain), `locales/*/${domain}.ts drifted from __snapshots__/${domain}.json`)
  }
})

test('merged catalogs resolve every key to the snapshot string', async () => {
  const merged = await loadIndex()
  for (const lang of LANGS) {
    const expected: Catalog = {}
    for (const domain of DOMAINS) Object.assign(expected, readSnapshot(domain)[lang])
    assert.deepEqual(sorted(merged[lang]!), sorted(expected), lang)
    assert.equal(merged.default[lang], merged[lang], `default export ${lang}`)
  }
})

test('pt, en and es have identical key sets, per domain and merged', async () => {
  const merged = await loadIndex()
  const keys = (o: Catalog) => Object.keys(o).sort()
  const part = (lang: string, domain: string) => (merged.PARTS[lang]![domain] ?? merged.LAZY_PARTS[lang]![domain])!
  for (const domain of [...DOMAINS, ...merged.LAZY_DOMAINS]) {
    const pt = keys(part('pt', domain))
    for (const lang of ['en', 'es']) {
      assert.deepEqual(keys(part(lang, domain)), pt, `${lang}/${domain}.js vs pt/${domain}.js`)
    }
  }
  for (const lang of ['en', 'es']) assert.deepEqual(keys(merged[lang]!), keys(merged.pt!), `${lang} vs pt`)
})

test('a key namespace lives in exactly one domain file', async () => {
  const { PARTS, LAZY_PARTS, LAZY_DOMAINS } = await loadIndex()
  for (const lang of LANGS) {
    const owner = new Map()
    for (const domain of [...DOMAINS, ...LAZY_DOMAINS]) {
      for (const key of Object.keys((PARTS[lang]![domain] ?? LAZY_PARTS[lang]![domain])!)) {
        const ns = key.split('.')[0]
        const prev = owner.get(ns)
        assert.ok(!prev || prev === domain, `${lang}: namespace "${ns}" is split across ${prev}.js and ${domain}.js`)
        owner.set(ns, domain)
      }
    }
  }
})

test('every catalog value is a non-empty string', async () => {
  const merged = await loadIndex()
  for (const lang of LANGS) {
    for (const [key, value] of Object.entries(merged[lang]!)) {
      assert.equal(typeof value, 'string', `${lang} ${key}`)
      assert.ok(value.length > 0, `${lang} ${key} is empty`)
    }
  }
})

test('the lazy domains are NOT in the main catalogs: their strings load with their chunk, and a static import in index.ts would put them back in the initial bundle', async () => {
  const idx = await loadIndex()
  for (const d of idx.LAZY_DOMAINS) {
    assert.ok(!idx.DOMAINS.includes(d), `${d} must not be an eager domain`)
    for (const lang of LANGS) assert.ok(!Object.keys(idx[lang]!).some((k) => k.startsWith(`${d}.`)), `${lang}: ${d}.* keys leaked into the main catalog`)
  }
})
