// The access ranking of scope=all (versioning-v6, QA r1): every pair of accesses has ONE defined winner, and the order is the documented one.
//
//   node --test server/domains/artifacts/artifactsRank.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { ACCESS_RANK, strongerAccess } from '../../db/artifacts.ts'
import { ACCESS_LEVELS } from '../../../client/src/components/artifacts/artifactsLogic.ts'
import type { ArtifactAccess } from '../../../shared/artifactVersions.ts'

/** Strongest first: an artifact-level grant outranks any chat-level one (design §4.6; QA r1). */
export const ORDER: ArtifactAccess[] = ['owner', 'project', 'manage', 'edit', 'chat_live_manage', 'chat_live_edit', 'chat_live_view', 'all_versions', 'versions', 'legacy_snapshot']

test('the table covers every access the client names, once, and no rank is shared (a tie would make the winner arbitrary)', () => {
  assert.deepEqual([...ORDER].sort(), [...ACCESS_LEVELS].sort())
  assert.deepEqual(Object.keys(ACCESS_RANK).sort(), [...ORDER].sort())
  assert.equal(new Set(Object.values(ACCESS_RANK)).size, ORDER.length)
})

test('every pair of accesses has a defined winner: the one earlier in the documented order, whichever way round', () => {
  let pairs = 0
  for (let i = 0; i < ORDER.length; i++) {
    for (let j = i + 1; j < ORDER.length; j++) {
      const [strong, weak] = [ORDER[i]!, ORDER[j]!]
      assert.equal(strongerAccess(strong, weak), strong, `${strong} over ${weak}`)
      assert.equal(strongerAccess(weak, strong), strong, `${weak} under ${strong}`)
      pairs++
    }
  }
  assert.equal(pairs, 45)
})

test('the named regression: artifact manage beats chat edit, and artifact edit beats chat manage', () => {
  assert.equal(strongerAccess('manage', 'chat_live_edit'), 'manage')
  assert.equal(strongerAccess('chat_live_edit', 'manage'), 'manage')
  assert.equal(strongerAccess('edit', 'chat_live_manage'), 'edit')
})
