// Isolamento entre dois usuários, contra as funções reais de db.js.
//
// Desde a W2-1 o isolamento é do banco: todas as conexões do app usam UM papel
// Postgres (o service principal), que não é dono das tabelas e não tem
// BYPASSRLS; FORCE ROW LEVEL SECURITY vale em toda tabela do app, e withTx
// (server/db/pool.js) define app.user_email / app.is_admin em cada transação.
// Os WHERE por dono continuam no SQL (defesa em profundidade).
//
// Este arquivo cria dois usuários de teste (*.test.invalid), popula um lado e
// tenta ler, alterar e apagar tudo do outro, com db.js conectado como o papel do
// app (ai_prism_app, criado por scripts/ci/pg-roles.sql). Depois confere no banco
// (SQL direto como superusuário, sem passar por db.js nem pela RLS) que nada
// mudou. Também prova que o dono consegue ler o próprio conteúdo (senão o teste
// poderia passar por um erro de conexão), e roda um SELECT cru como o papel do
// app em cada tabela por usuário: 0 linhas alheias.
//
// Requisitos: Postgres com pgvector e um host local. Padrão: o banco do
// `npm run local:up` (the local dev database, ai_prism), cujo usuário é superusuário
// (aplica as migrações, as grants e, se faltar, o papel do app). Sem banco, ou
// sem a extensão vector, a suíte inteira é pulada (skip), não falha. Para apontar
// outro host defina ISOLATION_TEST_ANY_HOST=1: o teste grava e apaga linhas de
// teste, então nunca aponte para produção.
//
//   node --test server/isolation.test.js
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE ||= '1'
env.LOCAL_PGVECTOR = '1'
// the service-principal pool would route every query through another identity
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
// the superuser of the test server (migrations, grants, raw checks) and the app
// role db.js connects as (scripts/ci/pg-roles.sql)
const SUPERUSER = env.PGUSER
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

function connectionOptions(user = SUPERUSER) {
  return {
    host: env.PGHOST,
    port: Number(env.PGPORT),
    user,
    password: env.PGPASSWORD,
    database: env.PGDATABASE,
    ssl: false,
    connectionTimeoutMillis: 2000,
  }
}

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST) && env.ISOLATION_TEST_ANY_HOST !== '1') {
    return `PGHOST=${env.PGHOST} não é local (defina ISOLATION_TEST_ANY_HOST=1 para usar outro banco de teste)`
  }
  const c = new pg.Client(connectionOptions())
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    if (!ext.rows.length) return 'pgvector ausente neste Postgres (brew install pgvector, ou a extensão não está instalada)'
    return null
  } catch (e) {
    return `sem Postgres em ${env.PGHOST}:${env.PGPORT} (${e.code || e.message}); rode npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}

const SKIP = await skipReason()
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const A = `iso-a-${stamp}@test.invalid`
const B = `iso-b-${stamp}@test.invalid`
const ADMIN_ROW = `iso-admin-${stamp}@test.invalid`
const TOOL_KEY = `iso-tool-${stamp}`
const MCP_SVC = `iso-mcp-${stamp}`
const MODEL_ID = `iso-model-${stamp}`
const VEC = Array.from({ length: 1024 }, (_, i) => (i % 7) / 10)
// RLS denial of a write (WITH CHECK): SQLSTATE 42501, "row-level security"
const rlsDenied = (e) => e?.code === '42501' && /row-level security/.test(e.message)

let db
let raw
let fx

async function q(sql, params = []) {
  return (await raw.query(sql, params)).rows
}

// As the superuser: the roles fixture (if the server lacks it), every migration
// (0003 = RLS) and the app role's grants. Then db.js connects as the app role.
async function prepareDatabase() {
  raw = new pg.Client(connectionOptions())
  await raw.connect()
  const hasRole = await raw.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
  if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') {
    await raw.query(fs.readFileSync(path.join(HERE, '..', 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
  }
  const { migrateUp } = await import('./db/migrate.ts')
  const { applyAppGrants } = await import('./db/grants.ts')
  await migrateUp(raw, { log: { log() {}, warn() {} } })
  await applyAppGrants(raw, { role: APP_ROLE, log: { log() {}, warn() {} } })
  env.PGUSER = APP_ROLE
}

async function setup() {
  await prepareDatabase()
  db = { ...(await import('./db/admins.ts')), ...(await import('./db/deckTemplates.ts')), ...(await import('./db/decks.ts')), ...(await import('./db/documents.ts')), ...(await import('./db/genieSeed.ts')), ...(await import('./db/images.ts')), ...(await import('./db/lifecycle.ts')), ...(await import('./db/mcpCatalog.ts')), ...(await import('./db/mcpConnections.ts')), ...(await import('./db/messages.ts')), ...(await import('./db/modelOverrides.ts')), ...(await import('./db/search.ts')), ...(await import('./db/sessions.ts')), ...(await import('./db/skills.ts')), ...(await import('./db/spreadsheets.ts')), ...(await import('./db/toolPolicy.ts')), ...(await import('./db/usageLedger.ts')) }
  await db.ensureSchema(A, 'token-a')

  const sA = await db.createSession(A, 'token-a', 'Sessão da Ana', 'm1', null, [])
  const mA = await db.addMessage(A, 'token-a', { sessionId: sA, role: 'user', content: 'segredo da Ana' })
  const aA = await db.addMessage(A, 'token-a', {
    sessionId: sA,
    role: 'assistant',
    content: 'resposta da Ana',
    model: 'm1',
    promptTokens: 100,
    completionTokens: 50,
  })
  await db.addToolCalls(A, 'token-a', aA.id, [{ id: 'c1', name: 'tool', args: {}, status: 'ok', result: 'r' }])
  await db.setMessageEmbedding(A, 'token-a', sA, mA.id, VEC)
  const deckA = await db.createDeck(A, 'token-a', sA, 'Deck da Ana', [{ html: '<section>x</section>' }], {})
  const sheetA = await db.createSpreadsheet(A, 'token-a', sA, 'Planilha da Ana', { title: 'P', sheets: [] })
  const docA = await db.createDocument(A, 'token-a', sA, 'Doc da Ana', '# Ana')
  const imgA = await db.createImage(A, 'token-a', sA, { prompt: 'p', model: 'm', volumePath: '/Volumes/a/x.png', contentType: 'image/png' })
  const skillA = await db.upsertSkill(A, 'token-a', {
    scope: 'user',
    name: `skill-ana-${stamp}`,
    title: 'Skill da Ana',
    description: 'd',
    body: 'corpo',
    triggers: [],
    source: 'write',
    enabled: true,
  })
  await db.adoptUserMcpConnection(A, 'token-a', `conn-ana-${stamp}`, 'comentário', 'ok')
  await db.insertUsageLedger(A, 'token-a', { sessionId: sA, kind: 'chat', model: 'm1', promptTokens: 1000, completionTokens: 1000, costUsd: 9.5 })
  await db.setGenieConversationId(A, 'token-a', sA, 'space-1', 'conv-ana')
  const compA = await db.insertCompaction(A, 'token-a', sA, { uptoMessageId: mA.id, content: 'resumo da Ana', messages: 1 })
  const tplA = await db.createDeckTemplate(A, 'token-a', { name: 'Modelo da Ana' })
  await db.selectDeckTemplate(A, 'token-a', tplA.id)
  await db.setSelectedImageModel(A, 'token-a', 'img-da-ana')
  // global admin rows, written as the superuser (no RLS for it)
  await q(`INSERT INTO app_admins (principal, kind, added_by) VALUES ($1, 'user', 'iso')`, [ADMIN_ROW])
  await q(`INSERT INTO app_tool_policy (tool_key, enabled, updated_by) VALUES ($1, true, 'iso')`, [TOOL_KEY])
  await q(`INSERT INTO app_mcp_catalog (service_name, display_name, added_by) VALUES ($1, 'MCP iso', 'iso')`, [MCP_SVC])
  await q(`INSERT INTO model_catalog_overrides (endpoint_id, enabled, sort_order, price_in, price_out, updated_by) VALUES ($1, true, 7, 1, 2, 'iso')`, [MODEL_ID])

  fx = { sA, mA: mA.id, aA: aA.id, deckA, sheetA, docA, imgA, skillA, connName: `conn-ana-${stamp}`, compA: compA.id, tplA: tplA.id }
  // the owner can read her own data: otherwise the negative checks below prove nothing
  assert.ok(await db.getSession(A, 'token-a', sA))
  assert.ok(await db.getDeck(A, 'token-a', deckA))
  assert.ok(await db.getDocument(A, 'token-a', docA))
  assert.equal((await db.listCompactions(A, 'token-a', sA)).length, 1)
  assert.ok(await db.getDeckTemplate(A, 'token-a', tplA.id))
  assert.equal(await db.getSelectedImageModel(A, 'token-a'), 'img-da-ana')
  return fx
}

async function cleanup() {
  if (!raw) return
  await raw.query(`DELETE FROM chat_sessions WHERE user_email = ANY($1)`, [[A, B]])
  await raw.query(`DELETE FROM usage_ledger WHERE user_email = ANY($1)`, [[A, B]])
  await raw.query(`DELETE FROM user_mcp_connections WHERE user_email = ANY($1)`, [[A, B]])
  await raw.query(`DELETE FROM skills WHERE owner_email = ANY($1)`, [[A, B]])
  await raw.query(`DELETE FROM user_template_selection WHERE user_email = ANY($1)`, [[A, B]])
  await raw.query(`DELETE FROM deck_templates WHERE user_email = ANY($1)`, [[A, B]])
  await raw.query(`DELETE FROM user_image_model_selection WHERE user_email = ANY($1)`, [[A, B]])
  await raw.query(`DELETE FROM studio_agent_runs WHERE runner_email = ANY($1)`, [[A, B]]).catch(() => {})
  await raw.query(`DELETE FROM studio_agents WHERE owner_email = ANY($1)`, [[A, B]]).catch(() => {})
  await raw.query(`DELETE FROM user_notifications WHERE recipient_email = ANY($1)`, [[A, B]]).catch(() => {})
  await raw.query(`DELETE FROM user_agent_state WHERE user_email = ANY($1)`, [[A, B]]).catch(() => {})
  await raw.query(`DELETE FROM user_oauth_tokens WHERE user_email = ANY($1)`, [[A, B]]).catch(() => {})
  await raw.query(`DELETE FROM app_admins WHERE principal = ANY($1)`, [[ADMIN_ROW, B]])
  await raw.query(`DELETE FROM app_tool_policy WHERE tool_key = $1`, [TOOL_KEY])
  await raw.query(`DELETE FROM app_mcp_catalog WHERE service_name = $1`, [MCP_SVC])
  await raw.query(`DELETE FROM model_catalog_overrides WHERE endpoint_id = $1`, [MODEL_ID])
  await raw.end().catch(() => {})
}

// no database → every test is skipped; a fixture error with a database is a failure
if (!SKIP) await setup()
const skip = SKIP || false
after(cleanup)

test('sessões: a outra usuária não lista, lê, renomeia nem apaga', { skip }, async () => {
  const list = await db.listSessions(B, 'token-b')
  assert.ok(!list.some((s) => s.id === fx.sA))
  assert.equal(await db.getSession(B, 'token-b', fx.sA), null)
  await db.updateSession(B, 'token-b', fx.sA, { title: 'invadida' })
  await db.touchSession(B, 'token-b', fx.sA)
  await db.deleteSession(B, 'token-b', fx.sA)
  const [row] = await q(`SELECT title FROM chat_sessions WHERE id = $1`, [fx.sA])
  assert.equal(row.title, 'Sessão da Ana')
})

test('mensagens: leitura, edição de variante e inserção numa sessão alheia são negadas', { skip }, async () => {
  assert.deepEqual(await db.listMessages(B, 'token-b', fx.sA), [])
  assert.equal(await db.getMessageRaw(B, 'token-b', fx.mA), null)
  assert.equal(await db.getMessageBlocks(B, 'token-b', fx.mA), null)
  assert.equal(await db.setDeckQuestionsAnswers(B, 'token-b', fx.mA, {}, 'now'), null)
  await assert.rejects(
    db.addMessage(B, 'token-b', { sessionId: fx.sA, role: 'user', content: 'injetada' }),
    (e) => e.status === 404
  )
  const [{ n }] = await q(`SELECT COUNT(*)::int AS n FROM chat_messages WHERE session_id = $1`, [fx.sA])
  assert.equal(n, 2)
})

test('variantes: um variant_group de outro usuário não reativa nem troca as variantes alheias', { skip }, async () => {
  const before = await q(`SELECT id, active FROM chat_messages WHERE session_id = $1 ORDER BY id`, [fx.sA])
  const bS = await db.createSession(B, 'token-b', 'Sessão do Bruno', 'm1', null, [])
  // B posta na própria sessão apontando o grupo da Ana: o UPDATE de grupo não pode tocar as linhas dela
  await db.addMessage(B, 'token-b', { sessionId: bS, role: 'assistant', content: 'x', variantGroup: fx.aA })
  await db.activateVariant(B, 'token-b', fx.aA)
  const after = await q(`SELECT id, active FROM chat_messages WHERE session_id = $1 ORDER BY id`, [fx.sA])
  assert.deepEqual(after, before)
})

test('tool calls: não entram numa mensagem alheia', { skip }, async () => {
  await db.addToolCalls(B, 'token-b', fx.aA, [{ id: 'evil', name: 'x', args: {}, status: 'ok' }])
  const [{ n }] = await q(`SELECT COUNT(*)::int AS n FROM chat_tool_calls WHERE message_id = $1`, [fx.aA])
  assert.equal(n, 1)
})

test('full export (result_refs): the owner and the members of a project chat read the refs with their OWN identity; a stranger never does', { skip }, async () => {
  const { getExportableToolCall } = await import('./db/genieExport.ts')
  const refs = { deepLink: null, items: [{ kind: 'genie-one', conversationId: 'c', responseId: 'r', itemId: 'i1', sql: 'SELECT 1 AS x', columns: [{ name: 'x', type: 'INT' }], inlineRows: 1, truncated: true, genieState: 'SUCCEEDED' }] }
  const msg = await db.addMessage(A, 'token-a', { sessionId: fx.sA, role: 'assistant', content: 'com refs', model: 'm1' })
  await db.addToolCalls(A, 'token-a', msg.id, [{ id: 'gx1', name: 'genie-one', args: {}, status: 'ok', result: 'r', resultRefs: refs }])

  // the owner reads her own refs, SQL included (the server needs it; the client never gets it)
  const own = await getExportableToolCall(A, 'token-a', fx.sA, msg.id, 'gx1')
  assert.equal(own?.refs.items[0].sql, 'SELECT 1 AS x')
  // B, with A's real ids: nothing, and no way to tell a missing call from a forbidden one
  assert.equal(await getExportableToolCall(B, 'token-b', fx.sA, msg.id, 'gx1'), null)
  assert.equal(await getExportableToolCall(B, 'token-b', fx.sA, msg.id, 'nope'), null)
  // a message id of A with the session id of B's own chat does not cross over either
  const bS = await db.createSession(B, 'token-b', 'Sessão do Bruno (export)', 'm1', null, [])
  assert.equal(await getExportableToolCall(B, 'token-b', bS, msg.id, 'gx1'), null)
  // nothing of A's row changed
  const [{ n }] = await q(`SELECT COUNT(*)::int AS n FROM chat_tool_calls WHERE message_id = $1 AND result_refs IS NOT NULL`, [msg.id])
  assert.equal(n, 1)

  // D24: in a project chat every member may export, each with her own identity; a non-member still gets nothing
  const projects = await import('./db/projects.ts')
  const proj = await projects.createProject(A, 'token-a', { name: `export-${stamp}` })
  const added = await projects.addMember(A, 'token-a', proj.id, { kind: 'user', principal: B, role: 'view' })
  assert.ok(!added?.error, JSON.stringify(added))
  const attached = await projects.attachSession(A, 'token-a', proj.id, fx.sA, { acknowledge: true })
  assert.ok(!attached?.error, JSON.stringify(attached))
  const asMember = await getExportableToolCall(B, 'token-b', fx.sA, msg.id, 'gx1')
  assert.equal(asMember?.refs.items[0].itemId, 'i1', 'a project member can export')
  const C = `isolation-c-${stamp}@test.invalid`
  assert.equal(await getExportableToolCall(C, 'token-c', fx.sA, msg.id, 'gx1'), null, 'a non-member never can')
  // leaving the project takes the access with it (the role is the CURRENT one)
  await projects.removeMember(A, 'token-a', proj.id, { kind: 'user', principal: B })
  assert.equal(await getExportableToolCall(B, 'token-b', fx.sA, msg.id, 'gx1'), null)
  await projects.detachSession(A, 'token-a', proj.id, fx.sA)
})

test('memória: embeddings alheios não são sobrescritos nem retornados pela busca', { skip }, async () => {
  const before = await q(`SELECT embedding::text AS e FROM chat_message_embeddings WHERE message_id = $1`, [fx.mA])
  await db.setMessageEmbedding(B, 'token-b', fx.sA, fx.mA, VEC.map((x) => -x))
  const after = await q(`SELECT embedding::text AS e FROM chat_message_embeddings WHERE message_id = $1`, [fx.mA])
  assert.deepEqual(after, before)

  const hits = await db.searchSessionsByVector(B, 'token-b', VEC, { minSimilarity: 0 })
  assert.ok(!hits.some((h) => h.id === fx.sA))
  const relevant = await db.retrieveRelevantMessages(B, 'token-b', fx.sA, VEC, { excludeRecent: 0, minSimilarity: 0 })
  assert.deepEqual(relevant, [])
  assert.deepEqual(await db.listMessagesMissingEmbedding(B, 'token-b', fx.sA), [])
})

test('artefatos: leitura, edição e exclusão alheias são negadas; criação em sessão alheia dá 404', { skip }, async () => {
  assert.equal(await db.getDeck(B, 'token-b', fx.deckA), null)
  assert.equal(await db.getSpreadsheet(B, 'token-b', fx.sheetA), null)
  assert.equal(await db.getDocument(B, 'token-b', fx.docA), null)
  assert.equal(await db.getImage(B, 'token-b', fx.imgA), null)
  assert.deepEqual(await db.listSessionImagePaths(B, 'token-b', fx.sA), [])
  assert.equal(await db.artifactSessionId(B, 'token-b', 'deck', fx.deckA), null)

  await db.updateDeckSlides(B, 'token-b', fx.deckA, 'invadido', [], {})
  await db.updateSpreadsheet(B, 'token-b', fx.sheetA, 'invadido', {})
  await db.updateDocument(B, 'token-b', fx.docA, 'invadido', 'x')
  const [d] = await q(`SELECT title FROM chat_decks WHERE id = $1`, [fx.deckA])
  const [s] = await q(`SELECT title FROM chat_spreadsheets WHERE id = $1`, [fx.sheetA])
  const [doc] = await q(`SELECT title FROM chat_documents WHERE id = $1`, [fx.docA])
  assert.equal(d.title, 'Deck da Ana')
  assert.equal(s.title, 'Planilha da Ana')
  assert.equal(doc.title, 'Doc da Ana')

  await assert.rejects(db.createDeck(B, 'token-b', fx.sA, 't', [], {}), (e) => e.status === 404)
  await assert.rejects(db.createSpreadsheet(B, 'token-b', fx.sA, 't', {}), (e) => e.status === 404)
  await assert.rejects(db.createDocument(B, 'token-b', fx.sA, 't', 'x'), (e) => e.status === 404)
  await assert.rejects(
    db.createImage(B, 'token-b', fx.sA, { prompt: 'p', model: 'm', volumePath: '/v', contentType: 'image/png' }),
    (e) => e.status === 404
  )
})

test('conexões MCP: lista, status e esquecimento só do dono', { skip }, async () => {
  assert.deepEqual(await db.listUserMcpConnections(B, 'token-b'), [])
  await db.setUserMcpStatus(B, 'token-b', fx.connName, 'down')
  await db.forgetUserMcpConnection(B, 'token-b', fx.connName)
  const [row] = await q(`SELECT status FROM user_mcp_connections WHERE user_email = $1 AND connection_name = $2`, [A, fx.connName])
  assert.equal(row.status, 'ok')
})

test('skills do usuário: leitura, edição, embedding e exclusão alheias são negadas', { skip }, async () => {
  assert.equal(await db.getSkill(B, 'token-b', fx.skillA), null)
  assert.equal(await db.deleteSkill(B, 'token-b', fx.skillA), false)
  assert.equal(
    await db.upsertSkill(B, 'token-b', { id: fx.skillA, scope: 'user', name: 'x', title: 'x', description: 'x', body: 'x', triggers: [], enabled: true }),
    null
  )
  await db.setSkillEmbedding(B, 'token-b', fx.skillA, VEC)
  const [row] = await q(`SELECT name, embedding IS NULL AS no_embedding FROM skills WHERE id = $1`, [fx.skillA])
  assert.equal(row.name, `skill-ana-${stamp}`)
  assert.equal(row.no_embedding, true)
})

test('conversa Genie: lida e gravada só pelo dono da sessão', { skip }, async () => {
  assert.equal(await db.getGenieConversationId(B, 'token-b', fx.sA, 'space-1'), null)
  await db.setGenieConversationId(B, 'token-b', fx.sA, 'space-1', 'evil')
  assert.equal(await db.getGenieConversationId(A, 'token-a', fx.sA, 'space-1'), 'conv-ana')
})

test('custos: o resumo de quem não é dono não soma gastos alheios', { skip }, async () => {
  const since = '1970-01-01T00:00:00Z'
  const mine = await db.usageTotals(A, 'token-a', { since, sessionId: fx.sA })
  assert.ok(mine.month.usd >= 9.5, `dona deve ver o próprio gasto (${mine.month.usd})`)
  assert.ok(mine.session.usd >= 9.5, 'e o da sessão')
  const theirs = await db.usageTotals(B, 'token-b', { since, sessionId: fx.sA })
  assert.equal(theirs.month.usd, 0)
  assert.equal(theirs.session?.usd ?? 0, 0)
})

test('compactions: a outra usuária não lista nem anexa resumo na sessão alheia', { skip }, async () => {
  assert.deepEqual(await db.listCompactions(B, 'token-b', fx.sA), [])
  await assert.rejects(db.insertCompaction(B, 'token-b', fx.sA, { uptoMessageId: fx.mA, content: 'invadido', messages: 1 }))
  const rows = await q(`SELECT content FROM chat_compactions WHERE session_id = $1`, [fx.sA])
  assert.deepEqual(rows.map((r) => r.content), ['resumo da Ana'])
})

test('modelos de deck: o modelo próprio da outra usuária não aparece, nem com a flag de admin', { skip }, async () => {
  const list = await db.listDeckTemplates(B, 'token-b')
  assert.ok(!list.some((t) => String(t.id) === String(fx.tplA)))
  assert.equal(await db.getDeckTemplate(B, 'token-b', fx.tplA), null)
  // a flag de admin abre só as linhas globais, nunca as próprias de outra pessoa
  assert.equal(await db.updateDeckTemplate(B, 'token-b', fx.tplA, { name: 'invadido' }, true), false)
  assert.equal(await db.deleteDeckTemplate(B, 'token-b', fx.tplA, true), false)
  assert.equal(await db.setDeckTemplateScope(B, 'token-b', fx.tplA, 'global', { admin: true }), false)
  const [row] = await q(`SELECT name, scope, user_email FROM deck_templates WHERE id = $1`, [fx.tplA])
  assert.deepEqual(row, { name: 'Modelo da Ana', scope: 'user', user_email: A })
})

test('logos do DS: marcar e desmarcar persiste, aceita várias variantes e só quem pode editar o DS muda as marcas', { skip }, async () => {
  const D = (n) => `data:image/png;base64,${n}`
  const own = await db.createDeckTemplate(A, 'token-a', {
    name: `Logos ${stamp}`,
    logoDataUrl: D('GUESS'),
    iconAssets: [
      { id: 'a1', kind: 'icon', label: 'cor', dataUrl: D('COLOR') },
      { id: 'a2', kind: 'image', label: 'branco', dataUrl: D('WHITE') },
      { id: 'a3', kind: 'lockup', label: 'preto', dataUrl: D('BLACK') },
    ],
  })
  // never curated: the column is NULL and the template reads as "no marks" (legacy fallback on the client)
  assert.equal((await db.getDeckTemplate(A, 'token-a', own.id)).logoMarks, null)
  // several variants at once; the data URL is resolved on the server from the stored asset, never taken from the client
  assert.equal(await db.setDeckTemplateLogoMarks(A, 'token-a', own.id, [
    { assetId: 'a1', variant: 'color', label: 'Principal' },
    { assetId: 'a2', variant: 'light', label: '' },
    { assetId: 'a3', variant: 'dark', label: '' },
  ]), true)
  let got = await db.getDeckTemplate(A, 'token-a', own.id)
  assert.deepEqual(got.logoMarks.map((m) => [m.assetId, m.variant, m.dataUrl]), [['a1', 'color', D('COLOR')], ['a2', 'light', D('WHITE')], ['a3', 'dark', D('BLACK')]])
  // the old columns follow, so every legacy reader keeps working
  assert.equal(got.logoDataUrl, D('WHITE'))
  assert.equal(got.logoLightDataUrl, D('COLOR'))
  // a guessed logo (legacy id) saved as a mark keeps the id of the uploaded asset with the same bytes
  assert.equal(await db.setDeckTemplateLogoMarks(A, 'token-a', own.id, [{ assetId: 'logo', variant: 'light', label: '' }]), true)
  got = await db.getDeckTemplate(A, 'token-a', own.id)
  assert.deepEqual(got.logoMarks.map((m) => [m.id, m.assetId]), [['logo:a2', 'a2']]) // the stored white logo is the bytes of a2
  // unmark one; an unknown asset id is refused (false) and changes nothing
  assert.equal(await db.setDeckTemplateLogoMarks(A, 'token-a', own.id, [{ assetId: 'a1', variant: 'color', label: '' }]), true)
  got = await db.getDeckTemplate(A, 'token-a', own.id)
  assert.deepEqual(got.logoMarks.map((m) => m.assetId), ['a1'])
  await assert.rejects(db.setDeckTemplateLogoMarks(A, 'token-a', own.id, [{ assetId: 'nope', variant: 'color', label: '' }]))
  assert.deepEqual((await db.getDeckTemplate(A, 'token-a', own.id)).logoMarks.map((m) => m.assetId), ['a1'])
  // unmark all: an explicit empty list (no logo), not NULL
  assert.equal(await db.setDeckTemplateLogoMarks(A, 'token-a', own.id, []), true)
  got = await db.getDeckTemplate(A, 'token-a', own.id)
  assert.deepEqual(got.logoMarks, [])
  assert.equal(got.logoDataUrl, '')
  // authz: another user, even flagged admin, cannot touch a personal DS
  assert.equal(await db.setDeckTemplateLogoMarks(B, 'token-b', own.id, [{ assetId: 'a2', variant: 'light', label: '' }], true), false)
  assert.deepEqual((await db.getDeckTemplate(A, 'token-a', own.id)).logoMarks, [])
  // a global DS: a non-admin owner-less caller cannot, an admin can
  await q(`UPDATE deck_templates SET scope = 'global' WHERE id = $1`, [own.id])
  assert.equal(await db.setDeckTemplateLogoMarks(B, 'token-b', own.id, [{ assetId: 'a2', variant: 'light', label: '' }], false), false)
  assert.equal(await db.setDeckTemplateLogoMarks(B, 'token-b', own.id, [{ assetId: 'a2', variant: 'light', label: '' }], true), true)
  await q(`UPDATE deck_templates SET scope = 'user' WHERE id = $1`, [own.id])
})

test('seleção de modelo: não seleciona o modelo próprio alheio nem mexe na seleção da outra', { skip }, async () => {
  assert.equal(await db.selectDeckTemplate(B, 'token-b', fx.tplA), false)
  const rows = await q(`SELECT user_email, template_id FROM user_template_selection WHERE user_email = ANY($1) ORDER BY user_email`, [[A, B]])
  const byUser = Object.fromEntries(rows.map((r) => [r.user_email, String(r.template_id)]))
  assert.equal(byUser[A], String(fx.tplA))
  assert.notEqual(byUser[B], String(fx.tplA))
})

test('modelo de imagem: a escolha de cada usuária é só dela', { skip }, async () => {
  assert.equal(await db.getSelectedImageModel(B, 'token-b'), null)
  await db.setSelectedImageModel(B, 'token-b', 'img-do-bruno')
  assert.equal(await db.getSelectedImageModel(A, 'token-a'), 'img-da-ana')
  const [row] = await q(`SELECT model_id FROM user_image_model_selection WHERE user_email = $1`, [A])
  assert.equal(row.model_id, 'img-da-ana')
})

test('administradores: todos leem; só com a flag de admin se grava (o banco nega o resto)', { skip }, async () => {
  assert.ok((await db.listAppAdmins(B, 'token-b')).some((a) => a.principal === ADMIN_ROW))
  await assert.rejects(db.addAppAdmin(B, 'token-b', B, 'user'), rlsDenied)
  await db.removeAppAdmin(B, 'token-b', ADMIN_ROW)
  assert.equal((await q(`SELECT count(*)::int AS n FROM app_admins WHERE principal = ANY($1)`, [[ADMIN_ROW, B]]))[0].n, 1)
  await db.addAppAdmin(B, 'token-b', B, 'user', { admin: true })
  await db.removeAppAdmin(B, 'token-b', B, { admin: true })
  assert.equal((await q(`SELECT count(*)::int AS n FROM app_admins WHERE principal = $1`, [B]))[0].n, 0)
})

test('catálogo MCP: todos leem; gravar e apagar exigem a flag de admin', { skip }, async () => {
  assert.ok((await db.listMcpCatalogRows(B, 'token-b')).some((r) => r.serviceName === MCP_SVC))
  await assert.rejects(db.upsertMcpCatalogEntry(B, 'token-b', MCP_SVC, { displayName: 'invadido', hidden: true }), rlsDenied)
  await db.deleteMcpCatalogEntry(B, 'token-b', MCP_SVC)
  const [row] = await q(`SELECT display_name, hidden FROM app_mcp_catalog WHERE service_name = $1`, [MCP_SVC])
  assert.deepEqual(row, { display_name: 'MCP iso', hidden: false })
})

test('política de tools: todos leem; mudar exige a flag de admin', { skip }, async () => {
  assert.equal((await db.getToolPolicy(B, 'token-b'))[TOOL_KEY], true)
  await assert.rejects(db.setToolPolicy(B, 'token-b', TOOL_KEY, false), rlsDenied)
  assert.equal((await q(`SELECT enabled FROM app_tool_policy WHERE tool_key = $1`, [TOOL_KEY]))[0].enabled, true)
})

test('catálogo de modelos: todos leem; preços e ordem só com a flag de admin', { skip }, async () => {
  assert.ok((await db.listModelOverrides(B, 'token-b'))[MODEL_ID])
  await assert.rejects(db.upsertModelOverride(B, 'token-b', MODEL_ID, { enabled: false }), rlsDenied)
  await assert.rejects(db.reorderModelOverrides(B, 'token-b', [MODEL_ID]), rlsDenied)
  assert.equal(await db.clearModelOverridePrices(B, 'token-b', [MODEL_ID]), 0)
  const [row] = await q(`SELECT enabled, sort_order, price_in::float8 AS p FROM model_catalog_overrides WHERE endpoint_id = $1`, [MODEL_ID])
  assert.deepEqual(row, { enabled: true, sort_order: 7, p: 1 })
})

test('SQL cru como o papel do app: 0 linhas alheias em toda tabela por usuário; sem BYPASSRLS, sem ser dono', { skip }, async () => {
  const { RLS_PER_USER_TABLES } = await import('./db/rls.ts')
  // what each per-user table holds of A's (counted as the superuser, without RLS)
  const ofA = {
    chat_sessions: [`user_email = $1`],
    chat_decks: [`user_email = $1`],
    chat_spreadsheets: [`user_email = $1`],
    chat_documents: [`user_email = $1`],
    chat_images: [`user_email = $1`],
    usage_ledger: [`user_email = $1`],
    user_mcp_connections: [`user_email = $1`],
    user_template_selection: [`user_email = $1`],
    user_image_model_selection: [`user_email = $1`],
    chat_messages: [`session_id IN (SELECT id FROM chat_sessions WHERE user_email = $1)`],
    chat_genie_conversations: [`session_id IN (SELECT id FROM chat_sessions WHERE user_email = $1)`],
    chat_compactions: [`session_id IN (SELECT id FROM chat_sessions WHERE user_email = $1)`],
    chat_message_embeddings: [`session_id IN (SELECT id FROM chat_sessions WHERE user_email = $1)`],
    chat_tool_calls: [`message_id IN (SELECT m.id FROM chat_messages m JOIN chat_sessions s ON s.id = m.session_id WHERE s.user_email = $1)`],
  }
  assert.deepEqual(Object.keys(ofA).sort(), [...RLS_PER_USER_TABLES].sort())
  const app = new pg.Client(connectionOptions(APP_ROLE))
  await app.connect()
  try {
    await app.query(`SET search_path TO ai_prism, public`)
    const me = (await app.query(`SELECT current_user AS me, r.rolbypassrls, r.rolsuper,
        pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = 'ai_prism.chat_sessions'::regclass)) AS owner
        FROM pg_roles r WHERE r.rolname = current_user`)).rows[0]
    assert.equal(me.me, APP_ROLE)
    assert.equal(me.rolbypassrls, false)
    assert.equal(me.rolsuper, false)
    assert.notEqual(me.owner, me.me, 'o papel do app não é o dono das tabelas')
    for (const t of RLS_PER_USER_TABLES) {
      const where = ofA[t][0]
      const [{ n: total }] = await q(`SELECT count(*)::int AS n FROM ${t} WHERE ${where}`, [A])
      assert.ok(total >= 1, `${t}: a fixture tem linhas da Ana (${total})`)
      // no identity at all
      const none = await app.query(`SELECT count(*)::int AS n FROM ${t} WHERE ${where}`, [A])
      assert.equal(none.rows[0].n, 0, `${t}: sem identidade, 0 linhas`)
      // B's identity, even with the admin flag on
      await app.query('BEGIN')
      await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'on', true)`, [B])
      const asB = await app.query(`SELECT count(*)::int AS n FROM ${t} WHERE ${where}`, [A])
      await app.query('COMMIT')
      // 0046 (O1): the admin flag alone reads no foreign row of ANY per-user table, the usage
      // ledger included; the admin aggregates go through the aip_admin_* definer functions
      assert.equal(asB.rows[0].n, 0, `${t}: como a outra usuária (admin inclusive), 0 linhas`)
      // the same identity without the flag sees none of A's rows, ledger included
      await app.query('BEGIN')
      await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true)`, [B])
      const plainB = await app.query(`SELECT count(*)::int AS n FROM ${t} WHERE ${where}`, [A])
      await app.query('COMMIT')
      assert.equal(plainB.rows[0].n, 0, `${t}: como a outra usuária sem a flag de admin, 0 linhas`)
    }
  } finally {
    await app.end().catch(() => {})
  }
})

test('model_route: o registro de roteamento da Ana volta só para ela; a outra usuária não o lê por lista nem por SQL como o papel do app', { skip }, async () => {
  const rec = { v: 1, mode: 'on', questions: 'r1', route: 'chat', applied: true, decision: { tier: 'complex', model: 'm1', segredo: `roteado-${stamp}` }, router: { endpoint: 'ep', status: 'ok', ms: 120 }, usage: { prompt_tokens: 900, completion_tokens: 0 } }
  const m = await db.addMessage(A, 'token-a', { sessionId: fx.sA, role: 'assistant', content: 'resposta roteada da Ana', model: 'm1', modelRoute: rec })
  // the owner reads it back through listMessages (otherwise the negative checks below prove nothing)
  const mine = (await db.listMessages(A, 'token-a', fx.sA)).find((x) => String(x.id) === String(m.id))
  assert.deepEqual(mine.model_route, rec)
  // the other user: not through her list of A's chat, and not on the row itself
  assert.deepEqual(await db.listMessages(B, 'token-b', fx.sA), [])
  const app = new pg.Client(connectionOptions(APP_ROLE))
  await app.connect()
  try {
    await app.query(`SET search_path TO ai_prism, public`)
    await app.query('BEGIN')
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true)`, [B])
    const rawRows = await app.query(`SELECT model_route FROM chat_messages WHERE id = $1`, [m.id])
    await app.query('COMMIT')
    assert.equal(rawRows.rows.length, 0, 'B nao enxerga a linha de A, com a coluna model_route')
  } finally {
    await app.end().catch(() => {})
  }
  // B's own chat never carries A's record
  const bS = await db.createSession(B, 'token-b', 'Sessao do B', 'm1', null, [])
  await db.addMessage(B, 'token-b', { sessionId: bS, role: 'assistant', content: 'resposta do B', model: 'm1' })
  assert.ok(!JSON.stringify(await db.listMessages(B, 'token-b', bS)).includes(`roteado-${stamp}`))
})

test('model_route (gravacao tardia): so a dona grava o registro de uma mensagem dela, uma vez; a outra usuaria nao grava nem sobrescreve', { skip }, async () => {
  const rec = { v: 1, mode: 'shadow', applied: false, tag: `tardio-${stamp}` }
  const m = await db.addMessage(A, 'token-a', { sessionId: fx.sA, role: 'assistant', content: 'sem registro', model: 'm1' })
  assert.equal(await db.setMessageModelRoute(B, 'token-b', m.id, rec), 0, 'B nao grava na mensagem de A')
  assert.equal((await q(`SELECT model_route FROM chat_messages WHERE id = $1`, [m.id]))[0].model_route, null)
  assert.equal(await db.setMessageModelRoute(A, 'token-a', m.id, rec), 1, 'A grava na propria')
  assert.deepEqual((await db.listMessages(A, 'token-a', fx.sA)).find((x) => String(x.id) === String(m.id)).model_route, rec)
  assert.equal(await db.setMessageModelRoute(A, 'token-a', m.id, { ...rec, tag: 'outro' }), 0, 'uma vez so: nao sobrescreve')
  assert.equal((await q(`SELECT model_route->>'tag' AS t FROM chat_messages WHERE id = $1`, [m.id]))[0].t, rec.tag)
})

test('turnos destacados (turn_runs): a outra usuária não lê, cancela, encerra nem anexa eventos ao turno da Ana, nem abre um na sessão dela; por SQL cru, 0 linhas', { skip }, async () => {
  const tr = await import('./db/turnRuns.ts')
  const mine = await tr.createTurnRun(A, 'token-a', { sessionId: fx.sA, route: 'chat', runAs: 'user', instanceId: `iso-${stamp}`, leaseMs: 60_000 })
  assert.ok(typeof mine === 'object' && mine.runId, 'a Ana abre o turno')
  const { runId } = mine
  assert.deepEqual(await tr.appendTurnEvents(A, 'token-a', runId, `iso-${stamp}`, { seqFrom: 1, seqTo: 2, events: [{ type: 'token', text: `segredo-${stamp}` }, { type: 'token', text: 'b' }] }, 60_000), { cancelRequested: false, leaseHeld: true })
  // the owner reads it back (otherwise the negative checks below prove nothing)
  assert.equal((await tr.readTurnEvents(A, 'token-a', runId, 0))?.events.length, 2)
  assert.equal((await tr.activeTurnForSession(A, 'token-a', fx.sA))?.runId, runId)
  // B: nothing by any door
  assert.equal(await tr.readTurnEvents(B, 'token-b', runId, 0), null)
  assert.equal(await tr.activeTurnForSession(B, 'token-b', fx.sA), null)
  assert.equal(await tr.requestCancel(B, 'token-b', runId), 'not_found')
  assert.equal(await tr.finishTurnRun(B, 'token-b', runId, `iso-${stamp}`, { status: 'cancelled', errorCode: null, messageId: null }), false)
  assert.deepEqual(await tr.appendTurnEvents(B, 'token-b', runId, `iso-${stamp}`, { seqFrom: 3, seqTo: 3, events: [{ type: 'token', text: 'x' }] }, 60_000), { cancelRequested: false, leaseHeld: false })
  assert.equal(await tr.recoverExpired(B, 'token-b', { runId, now: new Date(Date.now() + 3_600_000) }), 0)
  await assert.rejects(tr.createTurnRun(B, 'token-b', { sessionId: fx.sA, route: 'chat', runAs: 'user', instanceId: 'b', leaseMs: 60_000 }), /row-level security/i, 'B não abre um turno na sessão da Ana')
  // as the app role, raw: B sees no row of A's, even with the admin flag on
  const app = new pg.Client(connectionOptions(APP_ROLE))
  await app.connect()
  try {
    await app.query(`SET search_path TO ai_prism, public`)
    for (const flag of ['on', 'off']) {
      await app.query('BEGIN')
      await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true)`, [B, flag])
      const r = await app.query(`SELECT (SELECT count(*)::int FROM turn_runs WHERE id = $1) AS runs, (SELECT count(*)::int FROM turn_events WHERE run_id = $1) AS events`, [runId])
      await app.query('COMMIT')
      assert.deepEqual(r.rows[0], { runs: 0, events: 0 }, `B (admin ${flag}): 0 linhas`)
    }
  } finally {
    await app.end().catch(() => {})
  }
  // nothing of A's changed
  const row = (await q(`SELECT status, cancel_requested_at, last_seq FROM turn_runs WHERE id = $1`, [runId]))[0]
  assert.deepEqual(row, { status: 'running', cancel_requested_at: null, last_seq: 2 })
  // and A can still cancel her own
  assert.equal(await tr.requestCancel(A, 'token-a', runId), 'cancelling')
})

test('aprovação de escrita MCP (C-06): a outra usuária não vê, decide nem reusa a aprovação da Ana; o nonce vale uma vez; sem resposta vira timeout', { skip }, async () => {
  const { dbApprovalStore } = await import('./db/mcpApprovals.ts')
  const store = dbApprovalStore({ timeoutMs: 1500, pollMs: 40 })
  const rec = await store.create(A, 'token-a', { server: 'x', tool: 'create_issue', args: { title: `segredo-${stamp}` }, toolCallId: 'c1' })
  assert.ok(rec.id && rec.nonce && rec.expiresAt)
  assert.equal(await store.decide(B, 'token-b', rec.id, rec.nonce, 'approve'), false, 'B, com o nonce certo, não decide')
  assert.equal(await store.wait(B, 'token-b', rec.id, {}), 'denied', 'B nem enxerga a linha: nunca é aprovação')
  assert.equal(await store.decide(A, 'token-a', rec.id, 'nonce-errado-0000000000', 'approve'), false, 'nonce errado')
  const waiting = store.wait(A, 'token-a', rec.id, {})
  assert.equal(await store.decide(A, 'token-a', rec.id, rec.nonce, 'approve'), true)
  assert.equal(await waiting, 'approved')
  assert.equal(await store.decide(A, 'token-a', rec.id, rec.nonce, 'deny'), false, 'o nonce vale uma vez')
  // the stored row holds the hash and no arguments
  const row = (await q(`SELECT nonce_hash, server, tool, state FROM mcp_tool_approvals WHERE id = $1`, [rec.id]))[0]
  assert.notEqual(row.nonce_hash, rec.nonce)
  assert.equal(JSON.stringify(row).includes(`segredo-${stamp}`), false, 'argumentos não são gravados')
  // no answer: a timeout, and the row ends `expired`
  const quick = dbApprovalStore({ timeoutMs: 120, pollMs: 30 })
  const r2 = await quick.create(A, 'token-a', { server: 'x', tool: 'create_issue', args: {}, toolCallId: 'c2' })
  assert.equal(await quick.wait(A, 'token-a', r2.id, {}), 'timeout')
  assert.equal((await q(`SELECT state FROM mcp_tool_approvals WHERE id = $1`, [r2.id]))[0].state, 'expired')
  assert.equal(await quick.decide(A, 'token-a', r2.id, r2.nonce, 'approve'), false, 'depois do prazo')
  // a stopped turn ends the wait with its reason
  const ac = new AbortController()
  const r3 = await store.create(A, 'token-a', { server: 'x', tool: 't', args: {}, toolCallId: 'c3' })
  const w3 = store.wait(A, 'token-a', r3.id, { signal: ac.signal })
  setTimeout(() => ac.abort(), 60)
  await assert.rejects(w3, /abort/i)
})

test('conexão OAuth opcional (D60): o estado de saúde é da organização e não carrega ninguém; a usuária reporta saúde só pela função; por SQL cru ninguém grava nem lê dado de outra pessoa', { skip }, async () => {
  const oc = await import('./db/oauthConnection.ts')
  const { withTx } = await import('./db/pool.ts')
  // the health row has no per-person column at all (a user's view of it cannot carry another user's data)
  const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = 'oauth_connection_health' ORDER BY column_name`)).map((r) => r.column_name)
  assert.deepEqual(cols, ['id', 'last_error_at', 'last_error_code', 'last_ok_at'])
  // A reports a failure through the function; B reads exactly that organization-wide fact, and B's own SQL cannot change it
  await withTx(A, 'token-a', (c) => oc.reportOauthHealth(c, false, 'timeout'))
  const seenByB = await withTx(B, 'token-b', (c) => oc.readOauthHealth(c))
  assert.equal(seenByB.lastErrorCode, 'timeout')
  const app = new pg.Client(connectionOptions(APP_ROLE))
  await app.connect()
  try {
    await app.query(`SET search_path TO ai_prism, public`)
    for (const flag of ['on', 'off']) {
      await app.query('BEGIN')
      await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true)`, [B, flag])
      const upd = await app.query(`UPDATE oauth_connection_health SET last_error_code = 'forjado'`)
      const del = await app.query(`DELETE FROM oauth_connection_health`)
      await app.query('COMMIT')
      assert.equal(upd.rowCount + del.rowCount, 0, `B (admin ${flag}): nenhuma linha de saúde muda por SQL cru`)
    }
  } finally {
    await app.end().catch(() => {})
  }
  assert.equal((await q(`SELECT last_error_code FROM oauth_connection_health WHERE id = 1`))[0].last_error_code, 'timeout')
})

test("agents: B never reaches A's private agent, versions, members, runs, requests, notifications or tokens", { skip }, async () => {
  const sa = await import('./db/studioAgents.ts')
  const sh = await import('./db/agentSharing.ts')
  const { withTx } = await import('./db/pool.ts')
  // A builds a private agent, publishes it, runs it, asks to share it, and a decision notifies her
  const ag = await withTx(A, 'token-a', async (c) => {
    const a = await sa.createStudioAgent(c, A, { name: `Agente da Ana ${stamp}`, description: 'privado' })
    await sa.saveDraft(c, a.id, { nodes: [{ id: 'n1' }], edges: [] }, a.revision)
    await sa.setMember(c, a.id, { kind: 'user', principal: `iso-c-${stamp}@test.invalid`, role: 'user' }, A)
    const v = await sa.publishVersion(c, a.id, A)
    await sa.startRun(c, { agentId: a.id, version: v.version, runnerEmail: A, trigger: 'manual' })
    await sh.requestShare(c, { agentId: a.id, version: v.version, scope: 'workspace', requestedBy: A, requestedByHash: 'h-a' })
    return { id: a.id, hash: v.graphHash }
  })
  // the owner reads her own: otherwise the negative checks prove nothing
  assert.ok(await withTx(A, 'token-a', (c) => sa.getStudioAgent(c, ag.id)))
  assert.equal((await withTx(A, 'token-a', (c) => sa.listVersions(c, ag.id))).length, 1)
  assert.equal((await withTx(A, 'token-a', (c) => sh.listShareRequests(c))).length, 1)
  // B through the real functions
  assert.equal(await withTx(B, 'token-b', (c) => sa.getStudioAgent(c, ag.id)), null)
  assert.deepEqual(await withTx(B, 'token-b', (c) => sa.listStudioAgents(c)), [])
  assert.deepEqual(await withTx(B, 'token-b', (c) => sa.listVersions(c, ag.id)), [])
  assert.deepEqual(await withTx(B, 'token-b', (c) => sh.listShareRequests(c)), [])
  assert.equal(await withTx(B, 'token-b', (c) => sh.withdrawShare(c, 1)), false)
  assert.equal(await withTx(B, 'token-b', (c) => sa.saveDraft(c, ag.id, { nodes: [], edges: [] }, 2)), null)
  assert.equal(await withTx(B, 'token-b', (c) => sa.removeMember(c, ag.id, 'user', `iso-c-${stamp}@test.invalid`)), 0)
  await assert.rejects(withTx(B, 'token-b', (c) => sa.publishVersion(c, ag.id, B)))
  // raw SQL as the app role, as B, with and without the admin flag: 0 rows of A's anywhere, no write
  const app = new pg.Client(connectionOptions(APP_ROLE))
  await app.connect()
  try {
    await app.query(`SET search_path TO ai_prism, public`)
    for (const flag of ['on', 'off']) {
      await app.query('BEGIN')
      await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true)`, [B, flag])
      // the admin's curation read is the one exception: the version under a pending request
      assert.equal((await app.query(`SELECT 1 FROM studio_agent_versions`)).rowCount, flag === 'on' ? 1 : 0, `studio_agent_versions: B (admin ${flag})`)
      for (const t of ['studio_agent_members', 'studio_agent_runs', 'user_notifications']) {
        assert.equal((await app.query(`SELECT 1 FROM ${t}`)).rowCount, 0, `${t}: B (admin ${flag}) reads nothing of A's`)
      }
      const seen = (await app.query(`SELECT id FROM studio_agents WHERE id = $1`, [ag.id])).rowCount
      const req = (await app.query(`SELECT id FROM agent_share_requests WHERE agent_id = $1`, [ag.id])).rowCount
      // an admin may read the agent under review and its request: that is the curation read, and only while the request is pending
      assert.equal(seen, flag === 'on' ? 1 : 0, `studio_agents: B (admin ${flag})`)
      assert.equal(req, flag === 'on' ? 1 : 0, `agent_share_requests: B (admin ${flag})`)
      assert.equal((await app.query(`UPDATE studio_agents SET name = 'invadido' WHERE id = $1`, [ag.id])).rowCount, 0)
      assert.equal((await app.query(`DELETE FROM studio_agents WHERE id = $1`, [ag.id])).rowCount, 0)
      assert.equal((await app.query(`UPDATE agent_share_requests SET status = 'approved' WHERE agent_id = $1`, [ag.id]).catch(() => ({ rowCount: 0 }))).rowCount, 0)
      await app.query('ROLLBACK')
    }
  } finally {
    await app.end().catch(() => {})
  }
  assert.equal((await q(`SELECT name FROM studio_agents WHERE id = $1`, [ag.id]))[0].name, `Agente da Ana ${stamp}`)

  // agents-t2 (0045): A's per-agent state, A2A context ids of her chat and OAuth token (ciphertext only); B reaches none of them
  const cat = await import('./db/agentCatalog.ts')
  const key = Buffer.alloc(32, 5)
  const secret = ['at', 'iso', stamp, 'zq'].join('_')
  await withTx(A, 'token-a', async (c) => {
    await cat.setAgentState(c, A, 'unity:iso-svc', { status: 'no_access', reasonCode: 'http_403' })
    await cat.saveAgentContext(c, A, fx.sA, 'a2a:iso', { contextId: 'ctx-iso', taskId: null })
    await cat.saveOAuthToken(c, A, 'iso-idp', { accessToken: secret, subject: 'sub-a' }, key)
  })
  assert.equal((await withTx(A, 'token-a', (c) => cat.listAgentStates(c, A))).length, 1, 'the owner reads her own state')
  assert.ok(await withTx(A, 'token-a', (c) => cat.getAgentContext(c, A, fx.sA, 'a2a:iso')))
  assert.equal((await withTx(A, 'token-a', (c) => cat.getOAuthToken(c, A, 'iso-idp', key)))?.accessToken, secret)
  assert.deepEqual(await withTx(B, 'token-b', (c) => cat.listAgentStates(c, A)), [])
  assert.equal(await withTx(B, 'token-b', (c) => cat.getAgentContext(c, A, fx.sA, 'a2a:iso')), null)
  assert.equal(await withTx(B, 'token-b', (c) => cat.getOAuthToken(c, A, 'iso-idp', key)), null)
  assert.deepEqual(await withTx(B, 'token-b', (c) => cat.listOAuthConnections(c, A)), [])
  assert.equal(await withTx(B, 'token-b', (c) => cat.deleteOAuthToken(c, A, 'iso-idp')), false)
  const app2 = new pg.Client(connectionOptions(APP_ROLE))
  await app2.connect()
  try {
    await app2.query(`SET search_path TO ai_prism, public`)
    for (const flag of ['on', 'off']) {
      await app2.query('BEGIN')
      await app2.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true)`, [B, flag])
      for (const t of ['user_agent_state', 'agent_contexts', 'user_oauth_tokens']) {
        assert.equal((await app2.query(`SELECT 1 FROM ${t}`)).rowCount, 0, `${t}: B (admin ${flag}) reads nothing of A's`)
        assert.equal((await app2.query(`DELETE FROM ${t}`)).rowCount, 0, `${t}: B (admin ${flag}) deletes nothing`)
      }
      assert.equal((await app2.query(`UPDATE user_oauth_tokens SET expires_at = now()`)).rowCount, 0)
      await app2.query('ROLLBACK')
    }
  } finally {
    await app2.end().catch(() => {})
  }
  // at rest it is ciphertext: the raw bytes hold no plaintext
  assert.equal((await q(`SELECT position(convert_to($1, 'UTF8') IN enc_access) AS p FROM user_oauth_tokens WHERE user_email = $2`, [secret, A]))[0].p, 0)
})

test("O1 (0046): an admin flag with user A's identity reads no admin_audit row directly and only A's ledger rows", { skip }, async () => {
  const ACTION = `iso.o1.${stamp}`
  await q(`INSERT INTO admin_audit (actor_hash, action, target) VALUES ('iso', $1, 'x')`, [ACTION])
  const app = new pg.Client(connectionOptions(APP_ROLE))
  await app.connect()
  try {
    await app.query(`SET search_path TO ai_prism, public`)
    await app.query('BEGIN')
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'on', true)`, [A])
    assert.equal((await app.query(`SELECT count(*)::int AS n FROM admin_audit WHERE action = $1`, [ACTION])).rows[0].n, 0, 'no raw admin_audit row, flag on')
    const ledger = (await app.query(`SELECT DISTINCT user_email FROM usage_ledger`)).rows.map((r) => r.user_email)
    assert.deepEqual(ledger, [A], 'only the identity\'s own ledger rows')
    // the audited path still works: the definer function lists the row for an admin, and only for one
    const listed = (await app.query(`SELECT action FROM aip_admin_list_audit(200, NULL, $1, NULL)`, [`iso.o1.${stamp}`])).rows
    assert.deepEqual(listed.map((r) => r.action), [ACTION])
    await app.query('ROLLBACK')
    await app.query('BEGIN')
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true)`, [A])
    assert.equal((await app.query(`SELECT count(*)::int AS n FROM aip_admin_list_audit(200, NULL, $1, NULL)`, [ACTION])).rows[0].n, 0, 'no flag, no rows from the function')
    await app.query('ROLLBACK')
  } finally {
    await app.end().catch(() => {})
    await q(`DELETE FROM admin_audit WHERE action = $1`, [ACTION]).catch(() => {})
  }
})
