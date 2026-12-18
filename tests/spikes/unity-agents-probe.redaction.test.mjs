import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('probe result redacts echoed credentials and redirect hosts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agents-t0-redaction-'));
  const syntheticCredential = 'SYNTHETIC_BEARER_SENTINEL_NOT_A_CREDENTIAL';
  const redirectHost = 'private-workspace.example';
  const server = createServer((request, response) => {
    if (request.url === '/api/2.0/preview/scim/v2/Me') {
      response.writeHead(302, {
        location: `https://${redirectHost}/login`,
        'content-type': 'application/json',
      });
      response.end(JSON.stringify({ message: request.headers.authorization || 'missing' }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error_code: 'NOT_FOUND', message: 'missing' }));
  });

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const bin = join(directory, 'bin');
    mkdirSync(bin);
    const fakeCli = join(bin, 'databricks');
    writeFileSync(fakeCli, `#!/usr/bin/env node\nconst args=process.argv.slice(2).join(' '); if(args.includes('auth env')) console.log(JSON.stringify({env:{DATABRICKS_HOST:'http://127.0.0.1:${port}'}})); else if(args.includes('auth token')) console.log(JSON.stringify({access_token:${JSON.stringify(syntheticCredential)}})); else process.exit(2);\n`);
    chmodSync(fakeCli, 0o755);

    const outputPath = join(directory, 'result.json');
    const scriptPath = new URL('../../scripts/spikes/unity-agents-probe.mjs', import.meta.url);
    const child = spawn(process.execPath, [scriptPath.pathname, '--profile', 'fixture', '--out', outputPath], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const [exitCode] = await once(child, 'close');
    const result = JSON.parse(readFileSync(outputPath, 'utf8'));
    const scimResult = result.q.q6_scim_me;

    assert.equal(exitCode, 0);
    assert.equal(stderr, '');
    assert.deepEqual({
      outputContainsCredential: String(scimResult.message || '').includes(syntheticCredential),
      outputContainsRedirectHost: String(scimResult.location || '').includes(redirectHost),
      stdoutContainsCredential: stdout.includes(syntheticCredential),
    }, {
      outputContainsCredential: false,
      outputContainsRedirectHost: false,
      stdoutContainsCredential: false,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});
