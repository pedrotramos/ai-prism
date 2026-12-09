// agents-t0 r4: teardown deletes only endpoints this probe's setup created. Setup tags every
// fixture with a random run id and records it in a local state file next to --out; teardown
// GETs each endpoint first and deletes only on a tag match (all-or-nothing). Fake CLI only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const SCRIPT = new URL('../../scripts/spikes/unity-agents-probe.mjs', import.meta.url).pathname;
const NAMES = ['aiprism-t0-open', 'aiprism-t0-closed'];
const TAG = 'aiprism_t0_run';

// A tiny in-memory serving-endpoint API backed by a JSON file, so state survives across CLI calls.
function fakeCli(dir) {
  const bin = join(dir, 'bin'); mkdirSync(bin, { recursive: true });
  const store = join(dir, 'store.json'); if (!existsSync(store)) writeFileSync(store, '{}');
  const log = join(dir, 'calls.log');
  writeFileSync(join(bin, 'databricks'), `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(${JSON.stringify(store)}, 'utf8'));
const save = () => fs.writeFileSync(${JSON.stringify(store)}, JSON.stringify(st));
const nameOf = (p) => decodeURIComponent(String(p).split('/').pop());
if (a[0] === 'auth' && a[1] === 'env') { console.log(JSON.stringify({ env: { DATABRICKS_HOST: process.env.FAKE_HOST || 'http://127.0.0.1:1' } })); process.exit(0); }
if (a[0] === 'auth' && a[1] === 'token') { console.log(JSON.stringify({ access_token: 'unit-test-token' })); process.exit(0); }
if (a[0] !== 'api') process.exit(2);
fs.appendFileSync(${JSON.stringify(log)}, a[1] + ' ' + a[2] + '\\n');
const body = a.includes('--json') ? JSON.parse(a[a.indexOf('--json') + 1]) : null;
if (a[1] === 'post') {
  if (st[body.name]) { console.error('RESOURCE_ALREADY_EXISTS'); process.exit(1); }
  st[body.name] = { id: 'id-' + body.name, tags: body.tags || [] }; save();
  console.log(JSON.stringify({ name: body.name, id: st[body.name].id })); process.exit(0);
}
if (a[1] === 'patch') { console.log('{}'); process.exit(0); }
if (a[1] === 'get') {
  const e = st[nameOf(a[2])];
  if (!e) { console.error('RESOURCE_DOES_NOT_EXIST: not found'); process.exit(1); }
  console.log(JSON.stringify({ name: nameOf(a[2]), id: e.id, tags: e.tags })); process.exit(0);
}
if (a[1] === 'delete') { delete st[nameOf(a[2])]; save(); console.log('{}'); process.exit(0); }
process.exit(2);
`);
  chmodSync(join(bin, 'databricks'), 0o755);
  return { bin, store, log };
}
async function run(args, bin, env = {}) {
  const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}` }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (c) => { stdout += c; }); child.stderr.on('data', (c) => { stderr += c; });
  const [code] = await once(child, 'close');
  return { code, stdout, stderr };
}
const readStore = (f) => JSON.parse(readFileSync(f, 'utf8'));
const deletes = (log) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('delete ')) : []);
const withDir = async (fn) => { const dir = mkdtempSync(join(tmpdir(), 'agents-t0-own-')); try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); } };
const STATE = (dir) => join(dir, 'unity-agents-fixtures.state.json');

test('setup tags each fixture with a random run id and records it in a state file next to --out', async () => {
  await withDir(async (dir) => {
    const f = fakeCli(dir); const out = join(dir, 'r.json');
    const r = await run(['--profile', 'fx', '--fixtures', 'setup', '--out', out], f.bin);
    assert.equal(r.code, 0, r.stderr);
    const st = readStore(f.store);
    const runIds = NAMES.map((n) => st[n].tags.find((t) => t.key === TAG)?.value);
    assert.ok(runIds.every((v) => /^[0-9a-f]{16}$/.test(v)), 'both endpoints carry a 16-hex run id tag');
    assert.equal(new Set(runIds).size, 1, 'one run id per setup run');
    const state = JSON.parse(readFileSync(STATE(dir), 'utf8'));
    assert.equal(state.runId, runIds[0]);
    assert.deepEqual([...state.created].sort(), [...NAMES].sort());
    assert.ok(!/unit-test-token|not-a-real-key/.test(readFileSync(STATE(dir), 'utf8')), 'no secret in the state file');
    // a second setup must not overwrite the record of live fixtures
    const r2 = await run(['--profile', 'fx', '--fixtures', 'setup', '--out', out], f.bin);
    assert.notEqual(r2.code, 0);
    assert.equal(JSON.parse(readFileSync(STATE(dir), 'utf8')).runId, runIds[0]);
  });
});

test('a setup run id differs between runs', async () => {
  const ids = [];
  for (let i = 0; i < 2; i++) await withDir(async (dir) => {
    const f = fakeCli(dir);
    await run(['--profile', 'fx', '--fixtures', 'setup', '--out', join(dir, 'r.json')], f.bin);
    ids.push(JSON.parse(readFileSync(STATE(dir), 'utf8')).runId);
  });
  assert.notEqual(ids[0], ids[1]);
});

test('teardown after setup deletes exactly the tagged fixtures and the state file', async () => {
  await withDir(async (dir) => {
    const f = fakeCli(dir); const out = join(dir, 'r.json');
    await run(['--profile', 'fx', '--fixtures', 'setup', '--out', out], f.bin);
    const r = await run(['--profile', 'fx', '--fixtures', 'teardown', '--out', out], f.bin);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(readStore(f.store), {});
    assert.equal(existsSync(STATE(dir)), false, 'the state file is removed once the fixtures are gone');
  });
});

test('teardown refuses, deleting nothing, when one endpoint carries another run id or no tag (all-or-nothing)', async () => {
  for (const foreign of [[{ key: TAG, value: 'ffffffffffffffff' }], []]) await withDir(async (dir) => {
    const f = fakeCli(dir); const out = join(dir, 'r.json');
    await run(['--profile', 'fx', '--fixtures', 'setup', '--out', out], f.bin);
    const st = readStore(f.store); st['aiprism-t0-closed'].tags = foreign; writeFileSync(f.store, JSON.stringify(st));
    const r = await run(['--profile', 'fx', '--fixtures', 'teardown', '--out', out], f.bin);
    assert.equal(r.code, 1);
    assert.deepEqual(deletes(f.log), [], 'no DELETE at all, not even for the endpoint that matched');
    assert.deepEqual(Object.keys(readStore(f.store)).sort(), [...NAMES].sort());
    assert.ok(existsSync(STATE(dir)), 'the state file stays so the operator can look');
  });
});

test('teardown refuses without a state file, and for a state file from another workspace', async () => {
  await withDir(async (dir) => {
    const f = fakeCli(dir); const out = join(dir, 'r.json');
    for (const n of NAMES) writeFileSync(f.store, JSON.stringify({ ...readStore(f.store), [n]: { id: 'x', tags: [{ key: TAG, value: '0123456789abcdef' }] } }));
    let r = await run(['--profile', 'fx', '--fixtures', 'teardown', '--out', out], f.bin);
    assert.equal(r.code, 1, 'no ownership record, no delete');
    assert.deepEqual(deletes(f.log), []);
    rmSync(f.store); const g = fakeCli(dir);
    await run(['--profile', 'fx', '--fixtures', 'setup', '--out', out], g.bin);
    r = await run(['--profile', 'fx', '--fixtures', 'teardown', '--out', out], g.bin, { FAKE_HOST: 'http://127.0.0.2:1' });
    assert.equal(r.code, 1, 'a different workspace host than the one setup ran against');
    assert.deepEqual(deletes(g.log), []);
  });
});

test('teardown tolerates an endpoint that is already gone, but still deletes the other if it is owned', async () => {
  await withDir(async (dir) => {
    const f = fakeCli(dir); const out = join(dir, 'r.json');
    await run(['--profile', 'fx', '--fixtures', 'setup', '--out', out], f.bin);
    const st = readStore(f.store); delete st['aiprism-t0-open']; writeFileSync(f.store, JSON.stringify(st));
    const r = await run(['--profile', 'fx', '--fixtures', 'teardown', '--out', out], f.bin);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(readStore(f.store), {});
  });
});

test('setup that only created one fixture still records it, so teardown can clean it up', async () => {
  await withDir(async (dir) => {
    const f = fakeCli(dir); const out = join(dir, 'r.json');
    // a pre-existing, foreign endpoint with a fixture name: create fails for it, and it must never be recorded as ours
    writeFileSync(f.store, JSON.stringify({ 'aiprism-t0-closed': { id: 'foreign', tags: [] } }));
    const r = await run(['--profile', 'fx', '--fixtures', 'setup', '--out', out], f.bin);
    assert.notEqual(r.code, 0);
    assert.deepEqual(JSON.parse(readFileSync(STATE(dir), 'utf8')).created, ['aiprism-t0-open']);
    const t = await run(['--profile', 'fx', '--fixtures', 'teardown', '--out', out], f.bin);
    assert.equal(t.code, 0, t.stderr);
    assert.deepEqual(Object.keys(readStore(f.store)), ['aiprism-t0-closed'], 'the foreign endpoint is untouched');
  });
});
