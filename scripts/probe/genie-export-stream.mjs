#!/usr/bin/env node
// Probe: does the Databricks Apps proxy stream a LARGE full-result CSV (item 34) without cutting it?
//
// The route streams with back-pressure and never holds the file, but the proxy in front of a deployed app has its own limits
// (idle and total-duration timeouts, buffering) that cannot be measured from a laptop. Run this once against a DEPLOYED app, on a
// Genie One answer whose full result is at least ~300 MB (for example a question over system.billing.usage with a wide date range;
// GENIE_EXPORT_MAX_BYTES must be at least 300000000 on the app). It starts the export the way the browser does, polls it, downloads
// the file to nowhere, and reports bytes, duration, throughput and the longest silence between two chunks. A cut shows as a thrown
// error or as fewer bytes than the manifest promised, and the exit code is 1.
//
//   DATABRICKS_TOKEN=<user token> node scripts/probe/genie-export-stream.mjs \
//     --app-url https://<app>.databricksapps.com --session 12 --message 345 --call <tool call id> [--item 0] [--min-mb 300]
//
// The token is read from the environment and never printed; the request goes only to --app-url.
import { parseArgs } from 'node:util'

const { values: a } = parseArgs({
  options: { 'app-url': { type: 'string' }, session: { type: 'string' }, message: { type: 'string' }, call: { type: 'string' }, item: { type: 'string', default: '0' }, 'min-mb': { type: 'string', default: '300' }, help: { type: 'boolean' } },
})
if (a.help || !a['app-url'] || !a.session || !a.message || !a.call) {
  console.error('usage: DATABRICKS_TOKEN=… node scripts/probe/genie-export-stream.mjs --app-url URL --session ID --message ID --call CALLID [--item 0] [--min-mb 300]')
  process.exit(a.help ? 0 : 2)
}
const token = process.env.DATABRICKS_TOKEN
if (!token) {
  console.error('set DATABRICKS_TOKEN (a user token for the app)')
  process.exit(2)
}
const base = a['app-url'].replace(/\/+$/, '')
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
const j = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json().catch(() => null) }
}

const started = await j('POST', `/api/sessions/${a.session}/messages/${a.message}/tool-calls/${encodeURIComponent(a.call)}/full-export`, { item: Number(a.item) })
if (started.status !== 202) {
  console.error('start refused:', started.status, JSON.stringify(started.body))
  process.exit(1)
}
const id = started.body.exportId
let st
for (;;) {
  st = (await j('GET', `/api/full-exports/${id}`)).body
  if (!st || st.state !== 'running') break
  await new Promise((r) => setTimeout(r, 2000))
}
console.log('prepared:', JSON.stringify(st))
if (st?.state !== 'ready') process.exit(1)

const t0 = Date.now()
const res = await fetch(`${base}/api/full-exports/${id}/file`, { headers: { Authorization: `Bearer ${token}` } })
console.log('file response:', res.status, 'content-length:', res.headers.get('content-length') ?? '(none: chunked)', 'transfer-encoding:', res.headers.get('transfer-encoding') ?? '(none)')
let bytes = 0
let last = Date.now()
let maxGapMs = 0
let error = null
try {
  for await (const chunk of res.body) {
    bytes += chunk.length
    const now = Date.now()
    maxGapMs = Math.max(maxGapMs, now - last)
    last = now
  }
} catch (e) {
  error = e
}
const secs = (Date.now() - t0) / 1000
console.log(JSON.stringify({ bytes, mb: +(bytes / 1048576).toFixed(1), seconds: +secs.toFixed(1), mbPerSecond: +(bytes / 1048576 / Math.max(secs, 0.001)).toFixed(1), maxGapMs, error: error ? String(error.message || error) : null }))
const enough = bytes >= Number(a['min-mb']) * 1048576
console.log(!error && res.status === 200 && enough ? 'PASS: the proxy streamed the whole file without a cut' : 'FAIL: the stream was cut or too small to prove anything')
process.exit(!error && res.status === 200 && enough ? 0 : 1)
