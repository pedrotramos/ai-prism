import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canonicalPrincipal, memberIdentity } from './memberPrincipal.ts'
import { normalizePrincipal } from '../server/access.ts'

// The rule the server stores members by (server/access.ts normalizePrincipal, then lower() in the INSERT) and the one the dialog matches rows by are
// the same function. This file is the guard against the two drifting apart again (QA r3: groups were lower-cased by the server, not by the UI).

test('canonicalPrincipal trims and lower-cases, for every kind', () => {
  assert.equal(canonicalPrincipal('  Ana@Example.COM '), 'ana@example.com')
  assert.equal(canonicalPrincipal('\tData Team\n'), 'data team')
  assert.equal(canonicalPrincipal('ÁREA Dados'), 'área dados')
  assert.equal(canonicalPrincipal(''), '')
})

test('memberIdentity is the kind plus the canonical principal: same text as a user and as a group are two members', () => {
  assert.equal(memberIdentity({ kind: 'user', principal: ' Team@Example.com ' }), 'user:team@example.com')
  assert.equal(memberIdentity({ kind: 'group', principal: ' Data  Team ' }), 'group:data  team', 'inner spaces are kept: the server keeps them')
  assert.notEqual(memberIdentity({ kind: 'user', principal: 'team' }), memberIdentity({ kind: 'group', principal: 'team' }))
  assert.equal(memberIdentity({ kind: 'group', principal: 'Data Team' }), memberIdentity({ kind: 'group', principal: 'DATA TEAM ' }))
})

test('it agrees with what the server stores, for every valid principal of every kind (no drift)', () => {
  const cases: [string, string][] = [
    ['user', 'Ana@Example.com'], ['user', '  BRUNO@EXAMPLE.COM  '], ['user', 'c.d+tag@Sub.Example.Org'],
    ['group', 'Data Team'], ['group', '  ADMINS '], ['group', 'Área Dados'], ['group', 'x'.repeat(256)],
  ]
  for (const [kind, raw] of cases) {
    const server = normalizePrincipal(kind, raw)
    assert.notEqual(server, null, `${kind} ${raw}`)
    assert.equal(canonicalPrincipal(raw), server, `${kind} ${JSON.stringify(raw)}`)
  }
})

test('the server and the dialog share one length limit, measured on the canonical form (İ expands when lower-cased)', async () => {
  const { MAX_PRINCIPAL_LENGTH } = await import('./memberPrincipal.ts')
  assert.equal(MAX_PRINCIPAL_LENGTH, 256)
  assert.equal(normalizePrincipal('group', 'İ'.repeat(129)), null)
  assert.notEqual(normalizePrincipal('group', 'İ'.repeat(128)), null)
})
