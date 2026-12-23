// A fake `databricks` CLI for the schedules-oauth script tests (sched-g-t6). Nothing here talks to Databricks.
//
// installFakeCli(dir) writes <dir>/bin/databricks (a bash shim that execs node on fake.mjs) and returns paths. Every call appends
// one JSON line {argv, stdinBytes} to <dir>/calls.jsonl (the stdin VALUE is never logged; put-secret stores it in
// <dir>/state/secrets.json so a test can compare it). Integrations live in <dir>/state/integrations.json.
//   FAKE_FAIL="<word>"      any call whose argv contains the word exits 1
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const APP_URL = 'https://ai-prism-1234.aws.databricksapps.com'

const FAKE_MJS = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
const dir = process.env.FAKE_DIR
const state = path.join(dir, 'state')
mkdirSync(state, { recursive: true })
const argv = process.argv.slice(2)
const chunks = []
if (!process.stdin.isTTY) for await (const c of process.stdin) chunks.push(c)
const stdin = Buffer.concat(chunks).toString('utf8')
let json
{
  const i = argv.indexOf('--json')
  if (i >= 0) { try { const v = argv[i + 1]; json = JSON.parse(v.startsWith('@') ? readFileSync(v.slice(1), 'utf8') : v) } catch {} }
}
appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ argv, json, stdinBytes: Buffer.byteLength(stdin) }) + '\\n')
const rd = (f, d) => (existsSync(path.join(state, f)) ? JSON.parse(readFileSync(path.join(state, f), 'utf8')) : d)
const wr = (f, v) => writeFileSync(path.join(state, f), JSON.stringify(v))
const out = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
// FAKE_ECHO_STDIN_ON_FAIL=<word>: a call whose argv has the word writes its STDIN to stderr and fails, like a CLI that echoes its input
// (the value is also kept in state/echoed.txt so a test can look for it in the wrapper's output).
if (process.env.FAKE_ECHO_STDIN_ON_FAIL && argv.includes(process.env.FAKE_ECHO_STDIN_ON_FAIL)) { writeFileSync(path.join(state, 'echoed.txt'), stdin); process.stderr.write('fake failure echoed stdin: ' + stdin + '\\n'); process.exit(1) }
// api post of the custom-app-integrations path is the REST create: FAKE_FAIL=create fails it too
const isRestCreate = argv[0] === 'api' && argv[1] === 'post'
if (process.env.FAKE_FAIL && (argv.includes(process.env.FAKE_FAIL) || (isRestCreate && process.env.FAKE_FAIL === 'create'))) { process.stderr.write('fake failure: ' + argv.join(' ') + '\\n'); process.exit(1) }
// The live limits (T0 Q-l, design 15.10), for create AND update: access TTL >= 5 min; single-use refresh tokens need an absolute session lifetime that is
// >= the refresh TTL and <= 525600; an update sends the FULL policy (all four fields).
const fail = (msg) => { process.stderr.write(msg + '\\n'); process.exit(1) }
function policyCheck(p, full) {
  if (p === undefined) return
  if (full) for (const k of ['access_token_ttl_in_minutes', 'refresh_token_ttl_in_minutes', 'enable_single_use_refresh_tokens', 'absolute_session_lifetime_in_minutes']) if (p[k] === undefined) fail('TTL of access token cannot be lower than 5 minutes (incomplete policy: ' + k + ')')
  if (p.access_token_ttl_in_minutes !== undefined && p.access_token_ttl_in_minutes < 5) fail('TTL of access token cannot be lower than 5 minutes')
  if (p.enable_single_use_refresh_tokens) {
    const abs = p.absolute_session_lifetime_in_minutes
    if (abs === undefined) fail('absolute session lifetime required')
    if (abs > 525600) fail('absolute session lifetime cannot exceed 525600 minutes')
    if (abs < p.refresh_token_ttl_in_minutes) fail('absolute session lifetime cannot be lower than the refresh token TTL')
  } else if (p.absolute_session_lifetime_in_minutes > 525600) fail('absolute session lifetime cannot exceed 525600 minutes')
}
const jsonArg = () => {
  const i = argv.indexOf('--json')
  const v = argv[i + 1]
  return JSON.parse(v.startsWith('@') ? readFileSync(v.slice(1), 'utf8') : v)
}
const [a, b, c] = argv
if (a === '--version') { console.log('Databricks CLI v1.30.0'); process.exit(0) }
if (a === 'apps' && b === 'get') { out({ name: argv[2], url: '${APP_URL}', service_principal_client_id: '00000000-1111-2222-3333-444444444444' }); process.exit(0) }
if (a === 'account' && b === 'custom-app-integration') {
  const list = rd('integrations.json', [])
  let n = rd('counter.json', 0)
  if (c === 'list') { out(list); process.exit(0) }
  if (c === 'create') {
    n += 1; wr('counter.json', n)
    policyCheck(jsonArg().token_access_policy, false)
    if (process.env.FAKE_FAIL_CREATE_NTH && String(n) === process.env.FAKE_FAIL_CREATE_NTH) { process.stderr.write('fake create failure SECRET-LEAK-PROBE\\n'); process.exit(1) }
    const body = jsonArg()
    const rec = { ...body, integration_id: 'int-' + n, client_id: 'cid-' + n }
    list.push(rec); wr('integrations.json', list)
    // FAKE_CREATE_NO_CLIENT_ID=1: the integration IS created but the answer omits its client id (a malformed answer)
    if (process.env.FAKE_CREATE_NO_CLIENT_ID === '1') { out({ integration_id: rec.integration_id }); process.exit(0) }
    out(body.confidential === false ? { integration_id: rec.integration_id, client_id: rec.client_id } : { integration_id: rec.integration_id, client_id: rec.client_id, client_secret: 'SECRET-' + n })
    process.exit(0)
  }
  if (c === 'update') {
    const id = argv[3]; const body = jsonArg()
    // the live API (T0 Q-l): an update must send the FULL token_access_policy
    policyCheck(body.token_access_policy, true)
    const rec = list.find((x) => x.integration_id === id)
    if (!rec) { process.stderr.write('not found\\n'); process.exit(1) }
    Object.assign(rec, body); wr('integrations.json', list); out({}); process.exit(0)
  }
  if (c === 'delete') { wr('integrations.json', list.filter((x) => x.integration_id !== argv[3])); out({}); process.exit(0) }
}
if (a === 'auth' && b === 'describe') { out({ details: { account_id: 'acct-0001' } }); process.exit(0) }
// REST: the AI agent create (is_agent:true) and the GET that reports it.
//   FAKE_REJECT_IS_AGENT=1  the API answers 400 naming is_agent       FAKE_IGNORE_IS_AGENT=1  the API drops the field (the GET says is_agent:false)
//   FAKE_NO_AGENT_FIELD=1   the GET never reports is_agent            (a seeded integration may carry is_agent itself)
if (a === 'api' && (b === 'post' || b === 'get') && /custom-app-integrations/.test(c)) {
  const list = rd('integrations.json', [])
  if (b === 'post') {
    let n = rd('counter.json', 0) + 1; wr('counter.json', n)
    const body = jsonArg()
    policyCheck(body.token_access_policy, false)
    if (process.env.FAKE_REJECT_IS_AGENT === '1' && 'is_agent' in body) { process.stderr.write('Error: Bad request: unknown field is_agent\\n'); process.exit(1) }
    if (process.env.FAKE_FAIL_CREATE_NTH && String(n) === process.env.FAKE_FAIL_CREATE_NTH) { process.stderr.write('fake create failure SECRET-LEAK-PROBE\\n'); process.exit(1) }
    const rec = { ...body, integration_id: 'int-' + n, client_id: 'cid-' + n }
    if (process.env.FAKE_IGNORE_IS_AGENT === '1') rec.is_agent = false
    list.push(rec); wr('integrations.json', list)
    if (process.env.FAKE_CREATE_NO_CLIENT_ID === '1') { out({ integration_id: rec.integration_id }); process.exit(0) }
    out({ integration_id: rec.integration_id, client_id: rec.client_id }); process.exit(0)
  }
  const rec = list.find((x) => x.integration_id === c.split('/').pop())
  if (!rec) { process.stderr.write('not found\\n'); process.exit(1) }
  const { is_agent, ...rest } = rec
  out(process.env.FAKE_NO_AGENT_FIELD === '1' || is_agent === undefined ? rest : { ...rest, is_agent }); process.exit(0)
}
if (a === 'secrets') {
  const scopes = rd('scopes.json', {})
  const secrets = rd('secrets.json', {})
  if (b === 'create-scope') {
    if (scopes[c]) { process.stderr.write('Error: Scope ' + c + ' already exists\\n'); process.exit(1) }
    scopes[c] = true; wr('scopes.json', scopes); process.exit(0)
  }
  if (b === 'list-secrets') { out(Object.keys(secrets).filter((k) => k.startsWith(c + '/')).map((k) => ({ key: k.slice(c.length + 1) }))); process.exit(0) }
  if (b === 'list-scopes') { out(Object.keys(scopes).map((name) => ({ name, backend_type: 'DATABRICKS' }))); process.exit(0) }
  // ACLs per scope (state/acls.json: {scope: {principal: permission}}); the creator's own MANAGE is not modelled (a recreated app has none)
  if (b === 'list-acls') { const acls = rd('acls.json', {}); out(Object.entries(acls[c] || {}).map(([principal, permission]) => ({ principal, permission }))); process.exit(0) }
  if (b === 'put-acl') { const acls = rd('acls.json', {}); (acls[c] = acls[c] || {})[argv[3]] = argv[4]; wr('acls.json', acls); process.exit(0) }
  if (b === 'put-secret') { secrets[c + '/' + argv[3]] = stdin; wr('secrets.json', secrets); process.exit(0) }
}
if (a === 'grants') {
  // grants get <type> <full_name> -o json  /  grants update <type> <full_name> --json {changes:[{principal, add:[...]}]}
  const key = b === 'get' || b === 'update' ? argv[2] + ' ' + argv[3] : ''
  const grants = rd('grants.json', {})
  if (b === 'get') { out({ privilege_assignments: grants[key] || [] }); process.exit(0) }
  if (b === 'update') {
    const body = jsonArg()
    const adds = (body.changes || []).flatMap((ch) => ch.add || [])
    // FAKE_PRIV_MODEL_1_0=1: a metastore on privilege model 1.0 (the live error of dbc-09a2f660, design 15.20): CREATE_SECRET is not applicable
    if (process.env.FAKE_PRIV_MODEL_1_0 === '1' && adds.includes('CREATE_SECRET')) { process.stderr.write('Error: Privilege CREATE SECRET is not applicable to this entity [' + argv[2] + ' ' + argv[3] + '] because of the privilege version of the metastore [1.0]\\n'); process.exit(1) }
    // FAKE_GRANT_ERROR=<text>: any other grant failure, with that text
    if (process.env.FAKE_GRANT_ERROR) { process.stderr.write('Error: ' + process.env.FAKE_GRANT_ERROR + '\\n'); process.exit(1) }
    const cur = grants[key] || []
    for (const ch of body.changes || []) {
      let row = cur.find((r) => r.principal === ch.principal)
      if (!row) { row = { principal: ch.principal, privileges: [] }; cur.push(row) }
      for (const p of ch.add || []) if (!row.privileges.includes(p)) row.privileges.push(p)
    }
    grants[key] = cur; wr('grants.json', grants); out({ privilege_assignments: cur }); process.exit(0)
  }
}
if (a === 'schemas') {
  // schemas get <full_name> / create <name> <catalog> / update <full_name> --owner <principal> (rung 2 of the key ladder: an app-SP-owned schema)
  const schemas = rd('schemas.json', {})
  if (b === 'get') { const sc = schemas[c]; if (!sc) { process.stderr.write('Error: Schema ' + c + ' does not exist.\\n'); process.exit(1) } out({ full_name: c, owner: sc.owner }); process.exit(0) }
  if (b === 'create') {
    const full = argv[3] + '.' + c
    if (schemas[full]) { process.stderr.write('Error: Schema ' + full + ' already exists\\n'); process.exit(1) }
    schemas[full] = { owner: 'deployer@example.com' }; wr('schemas.json', schemas); out({ full_name: full, owner: 'deployer@example.com' }); process.exit(0)
  }
  if (b === 'update') {
    const sc = schemas[c]; if (!sc) { process.stderr.write('Error: Schema ' + c + ' does not exist.\\n'); process.exit(1) }
    const i = argv.indexOf('--owner'); if (i >= 0) sc.owner = argv[i + 1]
    wr('schemas.json', schemas); out({ full_name: c, owner: sc.owner }); process.exit(0)
  }
}
if (a === 'auth' && b === 'token') { out({ access_token: 'fake-oauth-token-never-printed', token_type: 'Bearer' }); process.exit(0) }
// bundle deploy / apps deploy / anything else: logged, succeeds
process.exit(0)
`

export function installFakeCli(dir) {
  const bin = path.join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  mkdirSync(path.join(dir, 'state'), { recursive: true })
  const mjs = path.join(dir, 'fake.mjs')
  writeFileSync(mjs, FAKE_MJS)
  writeFileSync(path.join(bin, 'databricks'), `#!/bin/bash\nexec "${process.execPath}" "${mjs}" "$@"\n`)
  chmodSync(path.join(bin, 'databricks'), 0o755)
  return { bin, calls: path.join(dir, 'calls.jsonl'), state: path.join(dir, 'state') }
}
