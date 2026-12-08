#!/usr/bin/env node
// T0 spike: Unity / serving agents and A2A, probed with the RUNNER's own identity.
// Usage: node scripts/spikes/unity-agents-probe.mjs --profile <name> --out <file.json> [--app <app-name>]
//        node scripts/spikes/unity-agents-probe.mjs --profile <name> --fixtures setup|teardown   (workspace admin only)
// Reads a short-lived token from `databricks auth token` in memory only; the token
// is never printed or written. The output keeps statuses, error codes and field
// NAMES, never bodies, tokens or the runner's e-mail (only a short hash).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const profile = opt('profile');
const out = opt('out', 'unity-agents-probe.result.json');
const appName = opt('app', 'ai-prism');
if (!profile) { console.error('missing --profile'); process.exit(2); }

const cli = (a) => execFileSync('databricks', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const host = JSON.parse(cli(['auth', 'env', '--profile', profile, '-o', 'json'])).env.DATABRICKS_HOST.replace(/\/$/, '');
const token = JSON.parse(cli(['auth', 'token', '--profile', profile, '-o', 'json'])).access_token;
const fx = opt('fixtures');
if (fx) { // fixtures: two external-model endpoints (no compute), one open to `users`, one not
  const api = (m, p, j) => { try { return JSON.parse(cli(['api', m, p, '--profile', profile, ...(j ? ['--json', JSON.stringify(j)] : [])]) || '{}'); } catch (e) { return { err: String(e.stderr || e.message).slice(0, 200) }; } };
  for (const n of ['aiprism-t0-open', 'aiprism-t0-closed']) {
    if (fx === 'teardown') { api('delete', `/api/2.0/serving-endpoints/${n}`); console.log('deleted', n); continue; }
    const r = api('post', '/api/2.0/serving-endpoints', { name: n, config: { served_entities: [{ name: 'ext', external_model: { name: 'gpt-4o-mini', provider: 'openai', task: 'llm/v1/chat', openai_config: { openai_api_key_plaintext: 'not-a-real-key-aiprism-t0' } } }] } });
    if (n.endsWith('open') && r.id) api('patch', `/api/2.0/permissions/serving-endpoints/${r.id}`, { access_control_list: [{ group_name: 'users', permission_level: 'CAN_QUERY' }] });
    console.log('created', n, r.err ? 'ERR' : 'ok');
  }
  process.exit(0);
}
const h8 = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 8);

async function call(method, url, body, extraHeaders = {}) {
  try {
    const r = await fetch(url, {
      method, redirect: 'manual', signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...extraHeaders },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch { /* not json */ }
    return {
      status: r.status,
      contentType: (r.headers.get('content-type') || '').split(';')[0],
      location: r.headers.get('location') ? new URL(r.headers.get('location'), url).origin + new URL(r.headers.get('location'), url).pathname : undefined,
      error_code: j?.error_code ?? j?.error?.code, message: String(j?.message ?? j?.error?.message ?? '').replace(/sk-[A-Za-z0-9*_-]+/g, 'sk-…').replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>').slice(0, 140) || undefined,
      keys: j && typeof j === 'object' ? Object.keys(j).slice(0, 12) : undefined, json: j,
    };
  } catch (e) { return { status: 0, error: String(e.cause?.code || e.name) }; }
}
const strip = ({ json, ...rest }) => rest;
const R = { probe: 'unity-agents-t0', at: new Date().toISOString(), hostHash: h8(host), profile, who: {}, q: {} };

// identity (Q6)
const me = await call('GET', `${host}/api/2.0/preview/scim/v2/Me`);
R.who = { userHash: h8(me.json?.userName ?? ''), status: me.status,
  groups: (me.json?.groups ?? []).map((g) => g.display), hasUsersGroup: (me.json?.groups ?? []).some((g) => g.display === 'users'),
  isAdmin: (me.json?.groups ?? []).some((g) => g.display === 'admins') };
R.q.q6_scim_me = { ...strip(me), groups: R.who.groups, hasUsersGroup: R.who.hasUsersGroup };

// Q1 list
const list = await call('GET', `${host}/api/2.0/serving-endpoints`);
const eps = list.json?.endpoints ?? [];
const tasks = {}; for (const e of eps) { const t = e.task ?? 'null'; tasks[t] = (tasks[t] || 0) + 1; }
R.q.q1_list = { ...strip(list), count: eps.length, taskHistogram: tasks,
  agentTaskEndpoints: eps.filter((e) => /agent/.test(e.task ?? '')).map((e) => ({ name: e.name, task: e.task })),
  fixtures: Object.fromEntries(['aiprism-t0-open', 'aiprism-t0-closed'].map((n) => [n, eps.some((e) => e.name === n)])) };
// per-endpoint GET on each fixture (visibility without CAN_QUERY)
R.q.q1_get_fixture = {};
for (const n of ['aiprism-t0-open', 'aiprism-t0-closed']) R.q.q1_get_fixture[n] = strip(await call('GET', `${host}/api/2.0/serving-endpoints/${n}`));

// Q2 invocation: native path and Responses API
const chat = { messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 };
R.q.q2_invoke = {};
for (const n of ['aiprism-t0-open', 'aiprism-t0-closed']) {
  R.q.q2_invoke[n] = {
    invocations: strip(await call('POST', `${host}/serving-endpoints/${n}/invocations`, chat)),
    responses: strip(await call('POST', `${host}/serving-endpoints/responses`, { model: n, input: 'ping', max_output_tokens: 16 })),
  };
}
R.q.q2_invoke.nonexistent_control = strip(await call('POST', `${host}/serving-endpoints/aiprism-t0-nonexistent/invocations`, chat));

// Q3 agent services
const as = await call('GET', `${host}/api/2.1/unity-catalog/agent-services`);
R.q.q3_agent_services_list = { ...strip(as), count: as.json?.agent_services?.length ?? 0 };
const cats = await call('GET', `${host}/api/2.1/unity-catalog/catalogs`);
const catNames = (cats.json?.catalogs ?? []).map((c) => c.name).filter((c) => !['system', '__databricks_internal', 'samples'].includes(c));
R.q.q3_agent_services_by_schema = {};
let firstSchema = null; // `${catalog}.${schema}` of the first non-system schema
for (const c of catNames.slice(0, 4)) {
  const sch = await call('GET', `${host}/api/2.1/unity-catalog/schemas?catalog_name=${encodeURIComponent(c)}`);
  for (const s of (sch.json?.schemas ?? []).filter((s) => s.name !== 'information_schema').slice(0, 6)) {
    firstSchema ??= `${c}.${s.name}`;
    const r = await call('GET', `${host}/api/2.1/unity-catalog/agent-services?parent=${encodeURIComponent(`schemas/${c}.${s.name}`)}`);
    R.q.q3_agent_services_by_schema[h8(`${c}.${s.name}`)] = { status: r.status, count: r.json?.agent_services?.length ?? 0, error_code: r.error_code };
  }
}
const myEmail = me.json?.userName ?? '';
const firstCat = catNames[0] ?? 'main';
R.q.q3_effective_permissions_agent_service = strip(await call('GET', `${host}/api/2.1/unity-catalog/effective-permissions/AGENT_SERVICE/${firstSchema ?? `${firstCat}.default`}.aiprism_t0_none?principal=${encodeURIComponent(myEmail)}`));
R.q.q3_permissions_agent_service = strip(await call('GET', `${host}/api/2.1/unity-catalog/permissions/AGENT_SERVICE/${firstSchema ?? `${firstCat}.default`}.aiprism_t0_none`));
// control: the same endpoint shape on a catalog the runner can see, for the runner and (when found) the app's SP client id
const effCat = await call('GET', `${host}/api/2.1/unity-catalog/effective-permissions/catalog/${encodeURIComponent(firstCat)}?principal=${encodeURIComponent(myEmail)}`);
R.q.q3_effective_permissions_control_catalog = { ...strip(effCat), principals: (effCat.json?.privilege_assignments ?? []).length };

// Q4 gateway invocation candidates (all against a name that does not exist; we read the status class)
R.q.q4_gateway_paths = {};
for (const [k, m, p] of [
  ['ai_gateway_root', 'GET', '/ai-gateway'],
  ['ai_gateway_agent_services', 'GET', '/ai-gateway/agent-services'],
  ['ai_gateway_invoke_agent', 'POST', '/ai-gateway/agent-services/aiprism_t0.none.none/invocations'],
  ['ai_gateway_responses', 'POST', '/ai-gateway/openai/v1/responses'],
  ['api_agent_services_invoke', 'POST', '/api/2.1/unity-catalog/agent-services/aiprism_t0.none.none:invoke'],
  ['api_2_0_ai_gateway_agents', 'GET', '/api/2.0/ai-gateway/agents'],
]) R.q.q4_gateway_paths[k] = { method: m, path: p, ...strip(await call(m, `${host}${p}`, m === 'POST' ? { model: 'aiprism_t0.none.none', input: 'ping' } : undefined)) };

// Q5 Databricks App with a bearer token (direct, not through the browser)
const apps = await call('GET', `${host}/api/2.0/apps/${encodeURIComponent(appName)}`);
const appUrl = apps.json?.url;
R.q.q5_app = { lookup: strip(apps), appHash: h8(appName) };
if (appUrl) {
  R.q.q5_app.root_bearer = strip(await call('GET', `${appUrl}/`));
  R.q.q5_app.root_no_auth = await (async () => { try { const r = await fetch(`${appUrl}/`, { redirect: 'manual', signal: AbortSignal.timeout(30000) }); return { status: r.status, location: r.headers.get('location') ? new URL(r.headers.get('location'), appUrl).origin : undefined }; } catch (e) { return { status: 0, error: e.name }; } })();
  R.q.q5_app.agent_card_bearer = strip(await call('GET', `${appUrl}/.well-known/agent-card.json`));
  R.q.q5_app.agent_card_legacy_bearer = strip(await call('GET', `${appUrl}/.well-known/agent.json`));
  R.q.q5_app.api_health_bearer = strip(await call('GET', `${appUrl}/api/health`));
}

writeFileSync(out, JSON.stringify(R, null, 2) + '\n');
console.log(`wrote ${out} (token never written)`);
