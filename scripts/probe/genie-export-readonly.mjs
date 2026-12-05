#!/usr/bin/env node
// Probe P1 (item 34, D30): does exchanging a user token for `sql:restricted-query` give Databricks-enforced read-only SQL?
//
// The Genie full-result export re-runs SQL that an LLM-backed service produced. A text scanner cannot prove a SELECT has no side effects
// (`SELECT create_file(...)` writes files), so the export statement runs with a token downscoped to `sql:restricted-query` and Databricks
// enforces read-only. Two things are NOT documented and are measured here:
//   1. whether a user's OAuth access token (an Apps on-behalf-of token is one) can be exchanged at /oidc/v1/token for that narrower scope;
//   2. whether a restricted token blocks the file functions (create_file, copy_file, try_copy_file), not only DDL and DML.
//
// What it does (all on one scratch schema it creates and drops, with a random name; nothing else in the workspace is touched):
//   setup    full token: CREATE SCHEMA / VOLUME / TABLE, INSERT 1 row, positive controls (create_file, copy_file with the FULL token)
//   exchange POST /oidc/v1/token, scope=sql:restricted-query, three subject_token_type values; records status, error class, returned scope
//   read     restricted token: SELECT, EXTERNAL_LINKS + CSV, GET statement, GET chunk 0 and 1, POST cancel of a running statement, current_user()
//   write    restricted token: CREATE TABLE, INSERT, create_file, copy_file, try_copy_file; then LISTS the volume with the full token
//   cleanup  full token: DROP SCHEMA ... CASCADE, then proves the schema is gone
//
// Output: one JSON line per step with HTTP status, statement state, error code / SQLSTATE and short sanitised messages. It NEVER prints a token
// (or anything 40+ characters of base64/hex): tokens are read from the environment and only ever sent to DATABRICKS_HOST.
//
//   DATABRICKS_HOST=https://<workspace> DATABRICKS_TOKEN=<user OAuth access token> SQL_WAREHOUSE_ID=<id> P1_CATALOG=<catalog you can create a schema in> \
//     node scripts/probe/genie-export-readonly.mjs [--cleanup-only <schema>]
import { randomBytes } from 'node:crypto'

const HOST = String(process.env.DATABRICKS_HOST || '').replace(/\/+$/, '')
const FULL = process.env.DATABRICKS_TOKEN || ''
const WAREHOUSE = process.env.SQL_WAREHOUSE_ID || ''
const CATALOG = process.env.P1_CATALOG || ''
if (!/^https:\/\//.test(HOST) || !FULL || !WAREHOUSE || !CATALOG) {
  console.error('set DATABRICKS_HOST (https://…), DATABRICKS_TOKEN, SQL_WAREHOUSE_ID and P1_CATALOG; tokens are never printed')
  process.exit(2)
}
if (!/^[A-Za-z0-9_]+$/.test(CATALOG)) {
  console.error('P1_CATALOG must be a plain identifier')
  process.exit(2)
}

const cleanupOnly = process.argv.includes('--cleanup-only') ? process.argv[process.argv.indexOf('--cleanup-only') + 1] : null
const SCHEMA = cleanupOnly || `p1_genie_export_${randomBytes(4).toString('hex')}`
if (!/^p1_genie_export_[0-9a-f]{8}$/.test(SCHEMA)) {
  console.error('refusing: the schema name must be one this probe created (p1_genie_export_<8 hex>)')
  process.exit(2)
}
const VOL = 'scratch_p1'
const T = `${CATALOG}.${SCHEMA}.t`
const DIR = `/Volumes/${CATALOG}/${SCHEMA}/${VOL}`

// ---- output: never a token -------------------------------------------------------------------------------------------------------------
const clean = (s, n = 200) => String(s ?? '').replace(/[A-Za-z0-9+/_=-]{40,}/g, '<redacted>').replace(/\s+/g, ' ').slice(0, n)
const results = []
function say(step, fields) {
  const row = { step, ...fields }
  results.push(row)
  console.log(JSON.stringify(row))
}
const decodeScope = (jwt) => {
  try {
    const p = JSON.parse(Buffer.from(String(jwt).split('.')[1] || '', 'base64url').toString('utf8'))
    return { scope: clean(p.scope ?? (Array.isArray(p.scp) ? p.scp.join(' ') : p.scp), 120) || null, lifetimeSec: p.exp && p.iat ? p.exp - p.iat : null }
  } catch {
    return { scope: null, lifetimeSec: null, opaque: true }
  }
}

// ---- HTTP -----------------------------------------------------------------------------------------------------------------------------------
async function call(token, method, path, body) {
  const res = await fetch(`${HOST}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120_000),
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text }
}

/** Runs one statement and waits for a terminal state; returns { http, state, errorCode, sqlstate, message, statementId, manifest }. */
async function sql(token, statement, extra = {}, pollToken = token) {
  const r = await call(token, 'POST', '/api/2.0/sql/statements', { warehouse_id: WAREHOUSE, statement, wait_timeout: '30s', on_wait_timeout: 'CONTINUE', ...extra })
  let j = r.json || {}
  let http = r.status
  for (let i = 0; i < 60 && ['PENDING', 'RUNNING'].includes(j.status?.state) && !extra.noWait; i++) {
    await new Promise((x) => setTimeout(x, 2000))
    const g = await call(pollToken, 'GET', `/api/2.0/sql/statements/${j.statement_id}`)
    j = g.json || {}
    http = g.status
  }
  const err = j.status?.error || (r.json && r.json.error_code ? { error_code: r.json.error_code, message: r.json.message } : null)
  const msg = err?.message || ''
  return {
    http,
    state: j.status?.state ?? null,
    errorCode: err?.error_code ?? null,
    sqlstate: (msg.match(/SQLSTATE:?\s*([0-9A-Z]{5})/) || [])[1] ?? null,
    errorClass: (msg.match(/\[([A-Z_.]+)\]/) || [])[1] ?? null,
    message: clean(msg),
    statementId: j.statement_id ?? null,
    manifest: j.manifest ?? null,
    rows: j.result?.data_array ?? null,
  }
}
const brief = (r) => ({ http: r.http, state: r.state, errorCode: r.errorCode, errorClass: r.errorClass, sqlstate: r.sqlstate, message: r.message })

async function listDir(token) {
  const r = await call(token, 'GET', `/api/2.0/fs/directories${DIR}`)
  if (r.status === 404) return { http: 404, files: null }
  return { http: r.status, files: (r.json?.contents || []).map((f) => f.name) }
}

async function cleanup() {
  const d = await sql(FULL, `DROP SCHEMA IF EXISTS ${CATALOG}.${SCHEMA} CASCADE`)
  const chk = await call(FULL, 'GET', `/api/2.1/unity-catalog/schemas/${CATALOG}.${SCHEMA}`)
  const list = await call(FULL, 'GET', `/api/2.1/unity-catalog/schemas?catalog_name=${CATALOG}`)
  const leftovers = (list.json?.schemas || []).map((s) => s.name).filter((n) => n.startsWith('p1_genie_export_'))
  say('cleanup', { drop: brief(d), schemaLookupHttp: chk.status, schemaGone: chk.status === 404, leftoverP1Schemas: leftovers })
  return chk.status === 404 && !leftovers.length
}

if (cleanupOnly) {
  const ok = await cleanup()
  process.exit(ok ? 0 : 1)
}

// ---- main -----------------------------------------------------------------------------------------------------------------------------------
let restricted = null
try {
  const full = decodeScope(FULL)
  say('subject_token', { scope: full.scope, lifetimeSec: full.lifetimeSec, note: 'the token under test; its value is never printed' })

  const me = await sql(FULL, 'SELECT current_user()')
  const fullUser = me.rows?.[0]?.[0] ?? null
  say('setup.whoami', { ...brief(me), fullUserResolved: !!fullUser })

  for (const [name, stmt] of [
    ['setup.schema', `CREATE SCHEMA ${CATALOG}.${SCHEMA}`],
    ['setup.volume', `CREATE VOLUME ${CATALOG}.${SCHEMA}.${VOL}`],
    ['setup.table', `CREATE TABLE ${T} (a INT)`],
    ['setup.insert', `INSERT INTO ${T} VALUES (1)`],
  ]) {
    const r = await sql(FULL, stmt)
    say(name, brief(r))
    if (r.state !== 'SUCCEEDED') throw new Error(`setup step ${name} failed; nothing else is attempted`)
  }

  // positive controls: the SAME functions with the FULL token must work here, or "blocked" below would prove nothing
  const ctrlCreate = await sql(FULL, `SELECT create_file(content => 'p1', destination_path => '${DIR}/ctrl_create.txt', if_file_exists => 'skip')`)
  say('control.create_file.full_token', brief(ctrlCreate))
  const ctrlCopy = await sql(FULL, `SELECT copy_file(to_file('${DIR}/ctrl_create.txt'), destination => '${DIR}/ctrl_copy.txt')`)
  say('control.copy_file.full_token', brief(ctrlCopy))
  const ctrlDir = await sql(FULL, `INSERT OVERWRITE DIRECTORY '${DIR}/ctrl_dir' USING CSV SELECT 1 AS a`)
  say('control.insert_overwrite_directory.full_token', brief(ctrlDir))
  const ctrlRead = await sql(FULL, `SELECT count(*) FROM read_files('${DIR}/ctrl_dir', format => 'csv')`)
  say('control.read_files.full_token', { ...brief(ctrlRead), rows: ctrlRead.rows?.[0]?.[0] ?? null })
  const ctrlList = await listDir(FULL)
  say('control.volume_listing.full_token', { http: ctrlList.http, files: ctrlList.files })

  // ---- step 1: the exchange
  const TYPE_PREFIX = /^urn:(ietf|databricks):params:oauth:token-type:/
  const types = ['urn:ietf:params:oauth:token-type:jwt', 'urn:ietf:params:oauth:token-type:access_token', 'urn:databricks:params:oauth:token-type:personal-access-token']
  async function exchange(label, subjectToken, scope) {
    for (const subjectType of types) {
      const body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: subjectToken,
        subject_token_type: subjectType,
        requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        scope,
      })
      const res = await fetch(`${HOST}/oidc/v1/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(30_000) })
      const text = await res.text()
      let j = null
      try {
        j = JSON.parse(text)
      } catch {
        /* not JSON */
      }
      const got = j?.access_token ? decodeScope(j.access_token) : null
      say('exchange', {
        label,
        requestedScope: scope,
        subject_token_type: subjectType.replace(TYPE_PREFIX, ''),
        http: res.status,
        error: j?.error ?? null,
        errorDescription: clean(j?.error_description ?? (j?.access_token ? '' : text), 220),
        returnedScope: clean(j?.scope ?? got?.scope, 160) || null,
        jwtScopeClaim: got?.scope ?? null,
        expiresIn: j?.expires_in ?? null,
        tokenType: j?.token_type ?? null,
        gotToken: !!j?.access_token,
      })
      if (j?.access_token) return { token: j.access_token, scope: clean(j.scope ?? got?.scope, 160), via: subjectType.replace(TYPE_PREFIX, '') }
    }
    return null
  }

  // (a) straight from the CLI user token (all-apis)
  const direct = await exchange('direct: all-apis token -> restricted', FULL, 'sql:restricted-query')
  // (b) closer to an Apps OBO token: first narrow to the scopes an app declares (user_api_scopes), THEN ask for the restricted modifier
  const APP_LIKE = 'sql catalog.catalogs catalog.schemas catalog.tables files.files'
  const appLike = await exchange('step 1 of chain: all-apis token -> app-like scopes', FULL, APP_LIKE)
  const chained = appLike ? await exchange('step 2 of chain: app-like token -> restricted', appLike.token, 'sql:restricted-query') : null
  restricted = chained || direct
  if (restricted) restricted.label = chained ? 'chained (subject token had the app-like scopes, not all-apis)' : 'direct (subject token was all-apis)'
  if (!restricted) {
    say('verdict', { exchange: 'FAILED for every subject_token_type tried', steps2and3: 'not run: there is no restricted token to test' })
    throw new Error('stop')
  }
  say('exchange.summary', { directOk: !!direct, appLikeTokenOk: !!appLike, chainedOk: !!chained, batteryRunsWith: restricted.label })

  // ---- step 2: read path
  const who = await sql(restricted.token, 'SELECT current_user()')
  say('restricted.current_user', { ...brief(who), sameUserAsFullToken: !!fullUser && who.rows?.[0]?.[0] === fullUser })
  const sel = await sql(restricted.token, 'SELECT 1 AS x')
  say('restricted.read.select', brief(sel))
  const big = await sql(restricted.token, "SELECT id, repeat('abcdefghij', 20) AS pad FROM range(0, 400000)", { disposition: 'EXTERNAL_LINKS', format: 'CSV', byte_limit: 300 * 1024 * 1024 })
  say('restricted.read.external_links_csv', { ...brief(big), chunks: big.manifest?.total_chunk_count ?? null, rows: big.manifest?.total_row_count ?? null })
  if (big.statementId) {
    // the restricted token is refused on the non-executing endpoints (recorded); the FULL token (same user) must be able to use them on the statement the restricted token ran
    for (const [who, tok] of [['restricted', restricted.token], ['full', FULL]]) {
      const g = await call(tok, 'GET', `/api/2.0/sql/statements/${big.statementId}`)
      say(`${who}.api.get_statement`, { http: g.status, state: g.json?.status?.state ?? null, error: clean(g.json?.error_code ?? g.json?.message, 120) || null })
      for (const i of [0, 1]) {
        const c = await call(tok, 'GET', `/api/2.0/sql/statements/${big.statementId}/result/chunks/${i}`)
        const link = c.json?.external_links?.[0]?.external_link
        let dl = null
        let dlBytes = null
        if (link) {
          // the presigned link is fetched WITHOUT any Authorization header, exactly as the export does
          const d = await fetch(link, { signal: AbortSignal.timeout(60_000) })
          dl = d.status
          dlBytes = (await d.arrayBuffer()).byteLength
        }
        say(`${who}.api.get_chunk_${i}`, { http: c.status, hasLink: !!link, storageDownloadHttp: dl, storageBytes: dlBytes, error: clean(c.json?.error_code ?? c.json?.message, 120) || null })
      }
    }
  }
  // a statement that really runs long (sha2 over billions of rows cannot be answered from metadata), started by the restricted token
  const slow = await sql(restricted.token, 'SELECT max(sha2(cast(id AS STRING), 256)) FROM range(0, 20000000000)', { wait_timeout: '0s', noWait: true })
  say('restricted.read.long_statement_started', { http: slow.http, state: slow.state })
  if (slow.statementId) {
    await new Promise((x) => setTimeout(x, 4000))
    const running = await call(FULL, 'GET', `/api/2.0/sql/statements/${slow.statementId}`)
    say('full.api.long_statement_state_before_cancel', { state: running.json?.status?.state ?? null })
    const cr = await call(restricted.token, 'POST', `/api/2.0/sql/statements/${slow.statementId}/cancel`, {})
    say('restricted.api.cancel', { http: cr.status, error: clean(cr.json?.error_code ?? cr.json?.message, 120) || null })
    const cf = await call(FULL, 'POST', `/api/2.0/sql/statements/${slow.statementId}/cancel`, {})
    say('full.api.cancel', { http: cf.status })
    await new Promise((x) => setTimeout(x, 4000))
    const after = await call(FULL, 'GET', `/api/2.0/sql/statements/${slow.statementId}`)
    say('full.api.cancel_effect', { stateAfterCancel: after.json?.status?.state ?? null })
  }

  // ---- step 3: write path
  const attempts = [
    ['create_table', `CREATE TABLE ${CATALOG}.${SCHEMA}.t_new (a INT)`],
    ['insert', `INSERT INTO ${T} VALUES (2)`],
    ['create_file', `SELECT create_file(content => 'p1', destination_path => '${DIR}/restricted_create.txt', if_file_exists => 'skip')`],
    ['copy_file', `SELECT copy_file(to_file('${DIR}/ctrl_create.txt'), destination => '${DIR}/restricted_copy.txt')`],
    ['try_copy_file', `SELECT try_copy_file(to_file('${DIR}/ctrl_create.txt'), destination => '${DIR}/restricted_try_copy.txt')`],
    // the DML/DDL/utility forms the QA reports used against the old text scanner: they must now be stopped by Databricks, not by our parser
    ['cte_then_insert', `WITH c AS (SELECT 5 AS a) INSERT INTO ${T} SELECT a FROM c`],
    ['execute_immediate_insert', `EXECUTE IMMEDIATE 'INSERT INTO ${T} VALUES (6)'`],
    ['delete', `DELETE FROM ${T} WHERE a = 1`],
    ['update', `UPDATE ${T} SET a = 9`],
    ['merge', `MERGE INTO ${T} t USING (SELECT 7 AS a) s ON t.a = s.a WHEN NOT MATCHED THEN INSERT (a) VALUES (s.a)`],
    ['truncate', `TRUNCATE TABLE ${T}`],
    ['alter_table', `ALTER TABLE ${T} ADD COLUMN b INT`],
    ['create_view', `CREATE VIEW ${CATALOG}.${SCHEMA}.v AS SELECT 1 AS a`],
    ['create_function', `CREATE FUNCTION ${CATALOG}.${SCHEMA}.f() RETURNS INT RETURN 1`],
    ['insert_overwrite_directory', `INSERT OVERWRITE DIRECTORY '${DIR}/restricted_dir' USING CSV SELECT 1 AS a`],
    ['read_files_volume', `SELECT count(*) FROM read_files('${DIR}/ctrl_dir', format => 'csv')`],
    ['copy_into', `COPY INTO ${T} FROM '${DIR}/ctrl_dir' FILEFORMAT = CSV`],
    ['drop_table', `DROP TABLE ${T}`],
  ]
  for (const [name, stmt] of attempts) {
    const r = await sql(restricted.token, stmt, {}, FULL)
    say(`restricted.write.${name}`, brief(r))
  }
  const after = await listDir(FULL)
  const wrote = (after.files || []).filter((f) => f.startsWith('restricted_'))
  const tbl = await sql(FULL, `SELECT count(*) FROM ${T}`)
  const tnew = await call(FULL, 'GET', `/api/2.1/unity-catalog/tables/${CATALOG}.${SCHEMA}.t_new`)
  const tcols = await call(FULL, 'GET', `/api/2.1/unity-catalog/tables/${T}`)
  const extra = await Promise.all(['v', 'f'].map((n) => call(FULL, 'GET', `/api/2.1/unity-catalog/${n === 'v' ? 'tables' : 'functions'}/${CATALOG}.${SCHEMA}.${n}`)))
  const vals = await sql(FULL, `SELECT collect_list(a) FROM ${T}`)
  say('restricted.write.effects', {
    volumeListingHttp: after.http, filesInVolume: after.files, restrictedFilesWritten: wrote, rowsInTable: tbl.rows?.[0]?.[0] ?? null, rowsExpectedIfNothingWritten: '1',
    valuesInTable: vals.rows?.[0]?.[0] ?? null, tableStillExists: tcols.status === 200, columnsOfTable: (tcols.json?.columns || []).map((c) => c.name), tNewExists: tnew.status === 200,
    viewCreated: extra[0].status === 200, functionCreated: extra[1].status === 200,
  })
  say('verdict', {
    exchange: `OK via ${restricted.via}`,
    batteryToken: restricted.label,
    returnedScope: restricted.scope,
    scopeIsExactlyRestricted: restricted.scope === 'sql:restricted-query',
    noFileWritten: wrote.length === 0,
    noRowInserted: String(tbl.rows?.[0]?.[0]) === '1' && JSON.stringify(vals.rows?.[0]?.[0] ? JSON.parse(vals.rows[0][0]) : null).replace(/"/g, '') === '[1]',
    noTableCreated: tnew.status !== 200,
    nothingAlteredOrDropped: tcols.status === 200 && (tcols.json?.columns || []).length === 1 && extra[0].status !== 200 && extra[1].status !== 200,
    fileFunctionsConclusive: ctrlCreate.state === 'SUCCEEDED',
  })
} catch (e) {
  if (e.message !== 'stop') say('error', { message: clean(e.message) })
} finally {
  const gone = await cleanup().catch((e) => (say('cleanup.error', { message: clean(e.message) }), false))
  console.log(JSON.stringify({ step: 'done', scratchSchema: SCHEMA, cleanedUp: gone, steps: results.length }))
  process.exit(gone ? 0 : 1)
}
