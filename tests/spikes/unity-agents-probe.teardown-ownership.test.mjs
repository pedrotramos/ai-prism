import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const SCRIPT = new URL('../../scripts/spikes/unity-agents-probe.mjs', import.meta.url).pathname;

test('teardown refuses to delete fixture names without ownership evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-t0-unowned-'));
  try {
    const bin = join(dir, 'bin');
    const callsFile = join(dir, 'delete-calls');
    const cli = join(bin, 'databricks');
    mkdirSync(bin, { recursive: true });
    writeFileSync(cli, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'env') console.log(JSON.stringify({ env: { DATABRICKS_HOST: 'http://127.0.0.1' } }));
else if (args[0] === 'auth' && args[1] === 'token') console.log(JSON.stringify({ access_token: 'synthetic-only' }));
else if (args[0] === 'api' && args[1] === 'delete') {
  require('node:fs').appendFileSync(${JSON.stringify(callsFile)}, args[2] + '\\n');
  console.log('{}');
} else process.exit(2);
`);
    chmodSync(cli, 0o755);

    const result = spawnSync(process.execPath, [SCRIPT, '--profile', 'fixture', '--fixtures', 'teardown'], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 30_000,
    });
    const deletes = (() => {
      try { return readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean); }
      catch { return []; }
    })();

    assert.deepEqual(deletes, [], 'unowned names must not be deleted');
    assert.notEqual(result.status, 0, 'teardown must refuse when no ownership record proves these are this probe\\'s fixtures');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
