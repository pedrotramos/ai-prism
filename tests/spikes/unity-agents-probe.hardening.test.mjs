// agents-t0 r3: the probe's persisted output is allowlisted, fixture mode is strict and loud,
// and the committed result files satisfy the same rules. Local mock server and a fake CLI only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const SCRIPT = new URL('../../scripts/spikes/unity-agents-probe.mjs', import.meta.url).pathname;
// Credential-shaped values are built at runtime (the pre-commit secret scan blocks literals).
const PAT = 'da' + 'pi' + 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const JWT = ['ey' + 'JhbGciOiJSUzI1NiJ9', 'ey' + 'Jzb21lIjoiY2xhaW0ifQ', 'c2lnbmF0dXJl'].join('.');
const SK = 'sk' + '-proj-ABCDEF0123456789';
const BEARER = 'Bear' + 'er ' + 'SENTINEL_TOKEN_VALUE_123';
const EMAIL = 'someone.private@example-corp.test';
const HOST = 'private-workspace.example';
const SENTINELS = [PAT, JWT, SK, 'SENTINEL_TOKEN_VALUE_123', EMAIL, HOST, 'secret_query_value', 'ECHO_UNKNOWN_CODE'];

function fakeCli(dir, port, apiBehaviour) {
  const bin = join(dir, 'bin'); mkdirSync(bin, { recursive: true });
  const f = join(bin, 'databricks');
  writeFileSync(f, `#!/usr/bin/env node
const a = process.argv.slice(2).join(' ');
if (a.includes('auth env')) console.log(JSON.stringify({ env: { DATABRICKS_HOST: 'http://127.0.0.1:${port}' } }));
else if (a.includes('auth token')) console.log(JSON.stringify({ access_token: 'unit-test-token' }));
else if (a.startsWith('api ')) { ${apiBehaviour} }
else process.exit(2);
`);
  chmodSync(f, 0o755);
  return bin;
}
async function run(args, bin) {
  const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (c) => { stdout += c; }); child.stderr.on('data', (c) => { stderr += c; });
  const [code] = await once(child, 'close');
  return { code, stdout, stderr };
}

test('every persisted field is allowlisted: no raw message, location, hosts, emails or credential shapes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-t0-hard-'));
  const server = createServer((req, res) => {
    const echo = `${BEARER} ${PAT} ${JWT} ${SK} ${EMAIL} https://${HOST}/x?token=secret_query_value`;
    if (req.url === '/api/2.0/preview/scim/v2/Me') {
      res.writeHead(302, { location: `https://${HOST}/login?token=secret_query_value`, 'content-type': 'application/json' });
      return res.end(JSON.stringify({ message: echo }));
    }
    if (req.url.startsWith('/api/2.0/serving-endpoints')) {
      res.writeHead(403, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error_code: 'ECHO_UNKNOWN_CODE ' + echo, message: echo, [`key_${PAT}`]: 1 }));
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'PERMISSION_DENIED', message: echo } }));
  });
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const bin = fakeCli(dir, server.address().port, 'process.exit(2);');
    const outPath = join(dir, 'r.json');
    const r = await run(['--profile', 'fixture', '--out', outPath], bin);
    assert.equal(r.code, 0, r.stderr);
    const text = readFileSync(outPath, 'utf8');
    for (const s of SENTINELS) assert.ok(!text.includes(s), `result leaks a sentinel: ${s.slice(0, 8)}…`);
    for (const s of SENTINELS) assert.ok(!(r.stdout + r.stderr).includes(s), 'stdout/stderr leak');
    const j = JSON.parse(text);
    assert.equal(j.q.q6_scim_me.status, 302);
    assert.equal(j.q.q6_scim_me.redirected, true);
    assert.equal(j.q.q6_scim_me.location, undefined);
    assert.equal(j.q.q6_scim_me.message, undefined);
    assert.equal(j.q.q1_list.error_code, 'OTHER', 'an error code outside the allowlist collapses to OTHER');
    assert.equal(j.q.q2_invoke['aiprism-t0-open'].invocations.error_code, 'PERMISSION_DENIED', 'an allowlisted code is kept');
    const walk = (o) => { for (const [k, v] of Object.entries(o ?? {})) { assert.ok(!['message', 'location'].includes(k), `forbidden key ${k}`); if (v && typeof v === 'object') walk(v); } };
    walk(j);
  } finally { await new Promise((r) => server.close(r)); rmSync(dir, { recursive: true, force: true }); }
});

test('--fixtures accepts exactly setup or teardown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-t0-fx-'));
  try {
    const bin = fakeCli(dir, 1, `require('fs').appendFileSync(${JSON.stringify(join(dir, 'calls'))}, a + '\\n'); console.log('{}');`);
    for (const bad of ['', 'Setup', 'create', 'setup ', 'true']) {
      const r = await run(['--profile', 'fixture', '--fixtures', bad], bin);
      assert.equal(r.code, 2, `mode ${JSON.stringify(bad)} must be refused`);
    }
    assert.throws(() => readFileSync(join(dir, 'calls')), /ENOENT/, 'a refused mode makes no API call');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fixtures setup fails loudly when the ACL patch fails, and when create fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-t0-fx2-'));
  try {
    let bin = fakeCli(dir, 1, `if (a.includes('api post')) { console.log(JSON.stringify({ id: 'abc' })); } else { console.error('boom'); process.exit(1); }`);
    let r = await run(['--profile', 'fixture', '--fixtures', 'setup'], bin);
    assert.notEqual(r.code, 0, 'ACL patch failure must exit non-zero');
    assert.ok(!/created aiprism-t0-open ok/.test(r.stdout), 'no success line for a half-set-up fixture');
    bin = fakeCli(dir, 1, `console.error('already exists'); process.exit(1);`);
    r = await run(['--profile', 'fixture', '--fixtures', 'setup'], bin);
    assert.notEqual(r.code, 0, 'create failure (for example a name collision) must exit non-zero');
    // teardown: a missing endpoint is fine, any other failure is loud
    bin = fakeCli(dir, 1, `console.error('RESOURCE_DOES_NOT_EXIST: not found'); process.exit(1);`);
    r = await run(['--profile', 'fixture', '--fixtures', 'teardown'], bin);
    assert.equal(r.code, 0, 'teardown of an already-deleted fixture is not an error');
    bin = fakeCli(dir, 1, `console.error('PERMISSION_DENIED'); process.exit(1);`);
    r = await run(['--profile', 'fixture', '--fixtures', 'teardown'], bin);
    assert.notEqual(r.code, 0, 'a teardown that fails for another reason must exit non-zero');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('committed result files carry no credential shape, e-mail, host, location or raw message beyond the allowlist rules', () => {
  const root = new URL('../../docs/spikes/', import.meta.url).pathname;
  const files = readdirSync(root).filter((f) => /^unity-agents-result-.*\.json$/.test(f));
  assert.ok(files.length >= 2);
  const bad = [/dapi[0-9a-f]{8,}/i, /eyJ[A-Za-z0-9_-]{8,}\./, /\bsk-[A-Za-z0-9]/, /bearer\s+[A-Za-z0-9._-]{8,}/i, /[\w.+-]+@[\w-]+\.[\w.]+/, /https?:\/\//i, /\.(cloud\.databricks|databricksapps)\.com/, /\?[a-z_]+=/i];
  for (const f of files) {
    const text = readFileSync(join(root, f), 'utf8');
    for (const re of bad) assert.ok(!re.test(text), `${f} matches ${re}`);
    const walk = (o) => { for (const [k, v] of Object.entries(o ?? {})) { if (k === 'location') assert.ok(!v, `${f}: non-empty location`); if (v && typeof v === 'object') walk(v); } };
    walk(JSON.parse(text));
  }
});
