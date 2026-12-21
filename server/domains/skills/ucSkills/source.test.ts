// SK1: the UC skills source adapter (server/domains/skills/ucSkills/source.ts). The user (OBO) token CANNOT call the UC skills metadata API
// (spike-uc-skills-scope.md: list/get/effective-permissions are 403 with every valid scope) but CAN use the Files API under
// /Skills/<catalog>/<schema>/<skill>/ with the `files` scope. So discovery and the SKILL.md read go through the Files API with
// the caller's token; metadata (etag, description) comes from the app SP calling the skills API when available, else from the
// SKILL.md frontmatter. The UC Volume fallback sits behind the same interface.
//
//   node --test server/domains/skills/ucSkills/source.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SKILL_BODY_MAX_CHARS,
  REF_MAX_FILES,
  REF_MAX_CHARS,
  SourceError,
  parseSkillMd,
  parseSourceUri,
  sha256Hex,
  createSkillsSource,
  probeSkillsApi,
} from './source.ts'

const HOST = 'https://ws.example.invalid'
const USER = 'user-obo-token-not-a-secret'
const SP = 'sp-token-not-a-secret'

const skillMd = (name: string, description: string, body = 'Do the thing.') => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`

type Call = { url: string; auth: string | null }
// a fake workspace: path -> { status, json | text }; every call is recorded with the bearer it carried
function fakeWorkspace(routes: Record<string, { status?: number; json?: unknown; text?: string }>) {
  const calls: Call[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input))
    const key = u.pathname.replace(/\/$/, '') + (u.search ? '' : '')
    const auth = new Headers(init?.headers).get('authorization')
    calls.push({ url: u.pathname + u.search, auth })
    const hit = routes[key] || routes[u.pathname]
    if (!hit) return new Response(JSON.stringify({ error_code: 'NOT_FOUND' }), { status: 404 })
    const status = hit.status ?? 200
    return new Response(hit.text !== undefined ? hit.text : JSON.stringify(hit.json ?? {}), { status })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

test('parseSkillMd: name + description frontmatter, the body after it, and the disable-model-invocation cap', () => {
  const p = parseSkillMd(`---\nname: sales-review\ndescription: Review a sales deck\ndisable-model-invocation: true\n---\n# Steps\n1. Read it\n`)
  assert.equal(p.name, 'sales-review')
  assert.equal(p.description, 'Review a sales deck')
  assert.equal(p.disableModelInvocation, true)
  assert.equal(p.body, '# Steps\n1. Read it\n')
  assert.equal(parseSkillMd(skillMd('a', 'b')).disableModelInvocation, false)
})

test('parseSkillMd: a SKILL.md without frontmatter name and description is refused (bad_frontmatter)', () => {
  for (const bad of ['no frontmatter at all', '---\nname: x\n---\nbody', '---\ndescription: y\n---\nbody', '---\nname: x\ndescription: y\nbody never closed']) {
    assert.throws(() => parseSkillMd(bad), (e) => e instanceof SourceError && e.code === 'bad_frontmatter', bad)
  }
})

test('parseSkillMd: the body is capped at 20,000 characters (too_large)', () => {
  assert.equal(SKILL_BODY_MAX_CHARS, 20000)
  assert.doesNotThrow(() => parseSkillMd(skillMd('a', 'b', 'x'.repeat(SKILL_BODY_MAX_CHARS - 1))))
  assert.throws(() => parseSkillMd(skillMd('a', 'b', 'x'.repeat(SKILL_BODY_MAX_CHARS + 1))), (e) => e instanceof SourceError && e.code === 'too_large')
})

test('sha256Hex is the plain sha256 of the text (our own pin, whatever the store reports)', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

test('parseSourceUri: uc-skills:<catalog>.<schema> and volume:/Volumes/<c>/<s>/<v>[/dir]; anything else is null', () => {
  assert.deepEqual(parseSourceUri('uc-skills:main.skills'), { kind: 'uc-skills', catalog: 'main', schema: 'skills', label: 'main.skills', root: '/Skills/main/skills' })
  assert.deepEqual(parseSourceUri('volume:/Volumes/main/skills/lib/team'), { kind: 'volume', label: 'main.skills.lib/team', root: '/Volumes/main/skills/lib/team' })
  for (const bad of ['', 'uc-skills:main', 'uc-skills:a.b.c', 'uc-skills:../x.y', 'volume:/etc/passwd', 'volume:/Volumes/a/b', 'volume:/Volumes/a/b/c/../../d', 'http://evil.invalid', 'uc-skills:ma in.s']) {
    assert.equal(parseSourceUri(bad), null, bad)
  }
})

test('list: discovers skill folders by listing /Skills/<c>/<s>/ through the Files API with the CALLER token (pages followed, files ignored)', async () => {
  const ws = fakeWorkspace({
    '/api/2.0/fs/directories/Skills/main/skills': {
      json: { contents: [{ name: 'a-skill', is_directory: true }, { name: 'README.md', is_directory: false }], next_page_token: 'p2' },
    },
  })
  // the second page is served by the same path with a page_token query: the fake keys on the path, so page 2 repeats; guard by token
  let page = 0
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input))
    if (u.pathname.startsWith('/api/2.0/fs/directories/Skills/main/skills')) {
      page++
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${USER}`)
      return new Response(JSON.stringify(u.searchParams.get('page_token') ? { contents: [{ name: 'b-skill', is_directory: true }] } : { contents: [{ name: 'a-skill', is_directory: true }, { name: 'README.md', is_directory: false }], next_page_token: 'p2' }), { status: 200 })
    }
    return ws.fetchImpl(input, init)
  }) as unknown as typeof fetch
  const src = createSkillsSource('uc-skills:main.skills', { host: HOST, fetchImpl })
  const refs = await src.list(USER)
  assert.deepEqual(refs.map((r) => r.name), ['a-skill', 'b-skill'])
  assert.equal(page, 2)
})

test('list: 404 -> not_found (preview off and schema missing look the same), 403 -> forbidden, 5xx -> unavailable', async () => {
  for (const [status, code] of [[404, 'not_found'], [403, 'forbidden'], [500, 'unavailable']] as const) {
    const ws = fakeWorkspace({ '/api/2.0/fs/directories/Skills/main/skills': { status, json: { error_code: 'X' } } })
    const src = createSkillsSource('uc-skills:main.skills', { host: HOST, fetchImpl: ws.fetchImpl })
    await assert.rejects(src.list(USER), (e) => e instanceof SourceError && e.code === code, String(status))
  }
})

test('readBundle: SKILL.md through the Files API with the caller token; scripts/ is ignored and listed; at most 5 reference files of 50,000 chars', async () => {
  assert.equal(REF_MAX_FILES, 5)
  assert.equal(REF_MAX_CHARS, 50000)
  const md = skillMd('a-skill', 'Does a thing')
  const refs = Array.from({ length: 7 }, (_, i) => ({ name: `ref${i}.md`, is_directory: false, file_size: 100 }))
  const ws = fakeWorkspace({
    '/api/2.0/fs/files/Skills/main/skills/a-skill/SKILL.md': { text: md },
    '/api/2.0/fs/directories/Skills/main/skills/a-skill': {
      json: { contents: [{ name: 'SKILL.md', is_directory: false, file_size: md.length }, { name: 'scripts', is_directory: true }, { name: 'big.md', is_directory: false, file_size: REF_MAX_CHARS + 1 }, ...refs] },
    },
    '/api/2.0/fs/directories/Skills/main/skills/a-skill/scripts': { json: { contents: [{ name: 'run.py', is_directory: false, file_size: 10 }] } },
  })
  const src = createSkillsSource('uc-skills:main.skills', { host: HOST, fetchImpl: ws.fetchImpl })
  const b = await src.readBundle(USER, { name: 'a-skill' })
  assert.equal(b.skillMd, md)
  assert.ok(ws.calls.every((c) => c.auth === `Bearer ${USER}`), 'every Files call carries the caller token')
  const ignored = b.files.filter((f) => f.kind === 'ignored')
  assert.ok(ignored.some((f) => f.path === 'scripts/' && f.reason === 'scripts'), 'a scripts/ folder is ignored and listed')
  assert.ok(ignored.some((f) => f.path === 'big.md' && f.reason === 'too_large'))
  assert.equal(b.files.filter((f) => f.kind === 'reference').length, REF_MAX_FILES)
  assert.ok(ignored.some((f) => f.reason === 'too_many'), 'references past the fifth are ignored and listed')
  assert.ok(!JSON.stringify(b).includes('run.py'), 'script contents/names are never ingested')
})

test('get: metadata (etag, description) from the SP calling the skills API; the user token never calls it', async () => {
  const ws = fakeWorkspace({
    '/api/2.1/unity-catalog/skills/main.skills.a-skill': { json: { etag: 'e-7', description: 'api description' } },
  })
  const src = createSkillsSource('uc-skills:main.skills', { host: HOST, fetchImpl: ws.fetchImpl, spToken: async () => SP })
  assert.deepEqual(await src.get(USER, { name: 'a-skill' }), { etag: 'e-7', description: 'api description', from: 'api' })
  assert.ok(ws.calls.every((c) => c.auth === `Bearer ${SP}`))
})

test('get: no SP token, or the API refuses/404s -> null (the caller falls back to the frontmatter); never throws', async () => {
  const none = createSkillsSource('uc-skills:main.skills', { host: HOST, fetchImpl: fakeWorkspace({}).fetchImpl, spToken: async () => null })
  assert.equal(await none.get(USER, { name: 'a-skill' }), null)
  const refused = createSkillsSource('uc-skills:main.skills', {
    host: HOST,
    fetchImpl: fakeWorkspace({ '/api/2.1/unity-catalog/skills/main.skills.a-skill': { status: 403 } }).fetchImpl,
    spToken: async () => SP,
  })
  assert.equal(await refused.get(USER, { name: 'a-skill' }), null)
})

test('the UC Volume fallback sits behind the same interface (list/get/readBundle) and has no skills API (get is null)', async () => {
  const md = skillMd('v-skill', 'from a volume')
  const ws = fakeWorkspace({
    '/api/2.0/fs/directories/Volumes/main/skills/lib/team': { json: { contents: [{ name: 'v-skill', is_directory: true }] } },
    '/api/2.0/fs/directories/Volumes/main/skills/lib/team/v-skill': { json: { contents: [{ name: 'SKILL.md', is_directory: false, file_size: md.length }] } },
    '/api/2.0/fs/files/Volumes/main/skills/lib/team/v-skill/SKILL.md': { text: md },
  })
  const src = createSkillsSource('volume:/Volumes/main/skills/lib/team', { host: HOST, fetchImpl: ws.fetchImpl, spToken: async () => SP })
  assert.equal(src.kind, 'volume')
  const [ref] = await src.list(USER)
  assert.equal(ref!.name, 'v-skill')
  assert.equal(await src.get(USER, ref!), null)
  assert.equal((await src.readBundle(USER, ref!)).skillMd, md)
})

test('probeSkillsApi: 200 -> on; 404 -> not_found (ambiguous: preview off OR schema missing); 403 -> forbidden; no SP -> no_credentials; volume -> not_applicable', async () => {
  const probe = (status: number | null, uri = 'uc-skills:main.skills', sp: string | null = SP) =>
    probeSkillsApi(uri, {
      host: HOST,
      fetchImpl: fakeWorkspace(status === null ? {} : { '/api/2.1/unity-catalog/skills': { status, json: {} } }).fetchImpl,
      spToken: async () => sp,
    })
  assert.equal((await probe(200)).state, 'on')
  assert.equal((await probe(404)).state, 'not_found')
  assert.equal((await probe(403)).state, 'forbidden')
  assert.equal((await probe(500)).state, 'unavailable')
  assert.equal((await probe(200, 'uc-skills:main.skills', null)).state, 'no_credentials')
  assert.equal((await probe(200, 'volume:/Volumes/a/b/c')).state, 'not_applicable')
})
