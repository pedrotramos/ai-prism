// SK1: the pure half of the admin release flow (server/domains/skills/ucSkills/releases.ts): build the pinned candidate from a source, detect
// a change by OUR sha256 (UC keeps no readable versions, so the pin is ours), and diff the pinned text against the source.
//
//   node --test server/domains/skills/ucSkills/releases.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRelease, detectChange, diffLines, releaseName } from './releases.ts'
import { sha256Hex } from './source.ts'
import type { UcSkillsSource } from './source.ts'

const md = (description: string, body = 'Do the thing.', extra = '') => `---\nname: sales-review\ndescription: ${description}\n${extra}---\n${body}\n`

// a source whose SKILL.md and SP metadata the test controls
function fakeSource(skillMd: string, meta: { etag: string; description: string } | null = null): UcSkillsSource & { reads: number } {
  const s = {
    kind: 'uc-skills' as const,
    label: 'main.skills',
    reads: 0,
    async list() {
      return [{ name: 'sales-review' }]
    },
    async get() {
      return meta ? { ...meta, from: 'api' as const } : null
    },
    async readBundle() {
      s.reads++
      return { skillMd, files: [{ path: 'scripts/', kind: 'ignored' as const, reason: 'scripts' as const }] }
    },
  }
  return s
}

test('releaseName: uc:<source>/<name>, so a UC skill never collides with an authored global skill', () => {
  assert.equal(releaseName('main.skills', 'sales-review'), 'uc:main.skills/sales-review')
})

test('buildRelease pins SKILL.md: body, our sha256 of the whole file, size, the cap flag and the ignored files', async () => {
  const text = md('Review a sales deck', 'Steps...', 'disable-model-invocation: true\n')
  const r = await buildRelease(fakeSource(text), 'tok', { name: 'sales-review' })
  assert.equal(r.name, 'uc:main.skills/sales-review')
  assert.equal(r.skillName, 'sales-review')
  assert.equal(r.sha256, sha256Hex(text))
  assert.equal(r.body, 'Steps...\n')
  assert.equal(r.sizeChars, 'Steps...\n'.length)
  assert.equal(r.disableModelInvocation, true)
  assert.equal(r.description, 'Review a sales deck')
  assert.equal(r.etag, null)
  assert.deepEqual(r.ignoredFiles, [{ path: 'scripts/', kind: 'ignored', reason: 'scripts' as const }])
})

test('buildRelease: etag and description come from the SP metadata when it answers, the frontmatter otherwise', async () => {
  const r = await buildRelease(fakeSource(md('from frontmatter'), { etag: 'e-9', description: 'from the api' }), 'tok', { name: 'sales-review' })
  assert.equal(r.etag, 'e-9')
  assert.equal(r.description, 'from the api')
})

test('detectChange compares OUR sha256 with the pinned one (an etag alone never decides)', async () => {
  const text = md('d')
  const row = { sha256: sha256Hex(text), source_etag: 'e-1', skill_name: 'sales-review' }
  const same = await detectChange(fakeSource(text, { etag: 'e-2', description: 'd' }), 'tok', row)
  assert.equal(same.changed, false, 'a new etag with the same content is not a change')
  const edited = await detectChange(fakeSource(md('d', 'edited body')), 'tok', row)
  assert.equal(edited.changed, true)
  assert.equal(edited.sha256, sha256Hex(md('d', 'edited body')))
})

test('diffLines: same / del / add per line, in order', () => {
  assert.deepEqual(diffLines('a\nb\nc', 'a\nB\nc\nd'), [
    { t: 'same', text: 'a' },
    { t: 'del', text: 'b' },
    { t: 'add', text: 'B' },
    { t: 'same', text: 'c' },
    { t: 'add', text: 'd' },
  ])
  assert.deepEqual(diffLines('x', 'x'), [{ t: 'same', text: 'x' }])
})
