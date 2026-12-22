// C3 QA r1: the evidence a review date is checked against is derived from the prompt itself, so the two cannot drift.
// Every system message the turn pushes into the model conversation is classified on the line above it:
//   // evidence: user-side   → what the user attached or supplied (kept as evidence)
//   // evidence: none        → instructions, policies and recalled context (never evidence)
// A new push without a marker fails here until its author decides which one it is.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { userSide, userSideEvidence } from './turn.ts'

type Loose = any

test('every system message pushed into the model conversation is classified as evidence: user-side | none', () => {
  // RS-13: the turn body is split across domains/chat/turn/*.ts (turn.ts is the barrel): every file is scanned
  const dir = new URL('./turn/', import.meta.url)
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts')).sort()
  assert.ok(files.includes('prepare.ts'), 'the scan reads turn/prepare.ts')
  const unmarked: string[] = []
  let pushes = 0
  for (const file of files) {
    const lines = readFileSync(new URL(file, dir), 'utf8').split('\n')
    lines.forEach((l, i) => {
      if (!/apiMessages\.push\(/.test(l)) return
      pushes++
      const window = lines.slice(i, i + 3).join(' ')
      if (!/role: 'system'|\.\.\.\(await|compactionContext/.test(window)) return
      if (!/evidence: (user-side|none)/.test(`${lines[i - 1] ?? ''} ${l}`)) unmarked.push(`turn/${file}:${i + 1}: ${l.trim()}`)
    })
  }
  assert.ok(pushes > 0, 'the scan saw the turn pushes')
  assert.deepEqual(unmarked, [], 'classify each push with a "// evidence: user-side|none" comment')
})

test('userSideEvidence = tagged messages + the last user message (text parts) + the user text; policies and old turns are not', () => {
  const brief = userSide({ role: 'system', content: 'NOTAS: revisar em 2026-11-30' })
  const msgs: Loose[] = [
    { role: 'system', content: 'POLÍTICA com exemplo 2020-01-01' },
    { role: 'user', content: 'pergunta antiga 01/02' },
    { role: 'assistant', content: 'resposta antiga 03/04' },
    brief,
    { role: 'user', content: [{ type: 'text', text: 'agora fecha em 30/11' }, { type: 'image_url', image_url: { url: 'data:x' } }] },
  ]
  const ev = userSideEvidence(msgs, 'texto do usuário')
  for (const needle of ['NOTAS: revisar em 2026-11-30', 'agora fecha em 30/11', 'texto do usuário']) assert.ok(ev.includes(needle), needle)
  for (const needle of ['2020-01-01', '01/02', '03/04']) assert.ok(!ev.includes(needle), needle)
})

test('the tag never reaches the gateway body', () => {
  const m = userSide({ role: 'system', content: 'x' })
  assert.equal(JSON.stringify(m), '{"role":"system","content":"x"}')
})
