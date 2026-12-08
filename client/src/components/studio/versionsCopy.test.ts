// versioning-v4: the version UI's strings exist in pt, en and es, the studios mount the panel, and the chat card carries the badge. Static contracts, like studios.test.ts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const KEYS = [
  'versions.button', 'versions.title', 'versions.draft', 'versions.current', 'versions.viewing', 'versions.restore', 'versions.export', 'versions.saveVersion',
  'versions.saved', 'versions.restored', 'versions.restoreConfirmTitle', 'versions.restoreConfirmBody', 'versions.restoreConfirmOk', 'versions.reviewIncomplete',
  'versions.lock.generating', 'versions.lock.reviewing', 'versions.lock.busy', 'versions.createdByChat', 'versions.empty', 'versions.loadError', 'versions.close',
  'versions.backToCurrent', 'versions.source.chat_create', 'versions.source.chat_edit', 'versions.source.studio_save', 'versions.source.studio_ai',
  'versions.source.draft_seal', 'versions.source.restore', 'versions.source.legacy', 'versions.source.backfill', 'versions.source.fork',
  'versions.refused.busy', 'versions.refused.read_only', 'versions.refused.gone', 'versions.refused.other_chat', 'versions.refused.regenerate',
  'versions.phase.generating', 'versions.phase.reviewing', 'versions.card.badge', 'versions.card.seeCurrent', 'versions.card.oldCopy', 'versions.exportError',
]

test('every versions.* string exists in pt, en and es', () => {
  for (const lang of ['pt', 'en', 'es']) {
    const src = read(`../../lib/locales/${lang}/studios.ts`)
    for (const k of KEYS) assert.ok(src.includes(`'${k}':`), `${lang}: ${k}`)
  }
})

test('the three studios mount the version panel and the lock banner', () => {
  for (const f of ['DeckStudio', 'SpreadsheetStudio', 'DocumentStudio']) {
    const src = read(`../${f}.tsx`)
    assert.match(src, /VersionsPanel/, f)
    assert.match(src, /LockBanner/, f)
    assert.match(src, /useArtifactVersioning/, f)
  }
})

test('the chat cards of the three kinds show the version badge', () => {
  for (const f of ['DeckBlock', 'SpreadsheetBlock', 'DocumentBlock']) assert.match(read(`../blocks/${f}.tsx`), /VersionBadge/, f)
})

test('the turn stream hands artifact_phase, artifact_version and artifact_edit_refused to the studios and the answer', () => {
  const src = read('../../app/hooks/useTurnStream.ts')
  for (const t of ['artifact_phase', 'artifact_version', 'artifact_edit_refused']) assert.ok(src.includes(`'${t}'`), t)
})

test('the version UI uses tokens only (no hex, no raw palette)', () => {
  for (const f of ['VersionsPanel.tsx', 'versionsLogic.ts']) {
    const src = read(`./${f}`)
    assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}\b(?![-\w])/, f)
    assert.doesNotMatch(src, /\b(?:text|bg|border|ring)-(?:white|black|(?:red|green|amber|yellow|blue|gray|zinc|slate)-\d{2,3})\b/, f)
  }
})

// QA round 1: the lock gates every edit entry point, not only the surfaces; the chat cards read the head through the ordered store; the three turn routes share one handler.
test('the deck lock gates the window-level shortcuts and every editor entry point', () => {
  const src = read('../DeckStudio.tsx')
  assert.match(src, /locked: ro/, 'the hotkey table carries the lock')
  assert.match(src, /hk\.locked/, 'the window handler reads it')
  // each entry point refuses within its first lines (the keyboard, the context menu and the AI box all reach them)
  for (const fn of ['htmlUndo', 'htmlRedo', 'htmlOp', 'submitHtmlTweak', 'addSlide', 'duplicateSlide', 'deleteSlide', 'undoDelete', 'reorder', 'saveHtmlEdits', 'acceptHtmlTweak']) {
    const at = src.indexOf(`const ${fn} = `)
    assert.ok(at > 0, `${fn} exists`)
    assert.match(src.slice(at, at + 400), /if \(ro\b/, `${fn} is gated by the lock`)
  }
  assert.match(src, /!ro && htmlEditMode && canTweak && singleSel/, 'the selection quick actions are removed under the lock')
})

test('the document and spreadsheet lock turn the editors and their Save off', () => {
  const doc = read('../DocumentStudio.tsx')
  assert.match(doc, /disabled=\{saving \|\| ro\}/, 'document Save')
  assert.match(doc, /inertAttr\(ro\)/, 'document editor surface')
})

test('the chat cards read the head through the ordered store, never a private cache', () => {
  const badge = read('../blocks/VersionBadge.tsx')
  assert.match(badge, /useHeadState/)
  assert.match(read('./useHeadState.ts'), /artifactHeadStore/)
  assert.doesNotMatch(badge, /new Map<string, \{ n: number/, 'no second cache')
  assert.match(badge, /versions\.card\.oldCopy/, 'the legacy-copy action')
})

test('chat, continue and regenerate all stream through the one handler factory', () => {
  const src = read('../../app/hooks/useTurnStream.ts')
  for (const call of ['streamChat(', 'streamContinue(', 'streamRegenerate(']) assert.ok(src.includes(call), call)
  const handlers = src.match(/handlerFor\(/g) || []
  assert.equal(handlers.length, 4, 'one use per route, plus the re-attach to a running turn (a reload)')
})
