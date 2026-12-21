// Gravações chaveadas por id que re-checam o dono DENTRO do próprio SQL.
//
// Todo o isolamento do AI Prism é app-level: as conexões Postgres compartilham a
// identidade do SP, então a única barreira é o WHERE por dono. Uma leitura que
// filtra pelo dono antes não basta se a gravação seguinte usa só o id (o id vem
// do cliente e é enumerável: BIGSERIAL). Cada helper aqui faz a gravação só
// quando a linha alvo pertence, via chat_sessions.user_email, ao chamador.
//
// Ports the fork's server/ownerScopedWrites.js (2.3.x), que checa papel de
// projeto (sessionWritableSql); aqui é sessionAccessSql (abaixo). Os helpers
// recebem um `client` com `query()` (pg Client/PoolClient ou um fake nos testes)
// e não importam db.js, então não há ciclo.
import { fitRefsToBudget } from './domains/chat/resultRefsBudget.ts'
import { persistableAgentMeta } from './domains/agents/agents/agentMeta.ts'
import { stampChartIds } from './chartIds.ts'

// W2-3 (projetos, design D4): uma conversa pode estar num projeto. Aí quem a
// usa (lê e posta) são os membros do projeto, pelo papel ATUAL; o criador não
// guarda nada ao sair. Uma conversa pessoal (project_id NULL) continua só do
// dono. A pertinência vem de ai_prism.aip_my_project_ids (migração 0008), que lê
// a identidade da transação (withTx): é a mesma regra que a RLS aplica, repetida
// aqui no SQL do app como defesa em profundidade. É um CONJUNTO calculado uma vez
// por comando (InitPlan), nunca uma chamada de função por linha (ADR-0016);
// o papel (manage = 2, owner = 3) continua em aip_project_rank, que toca uma linha.

/** Subconsulta escalar (um InitPlan) com os projetos de que o chamador é membro, como bigint[]. O cast é o que faz `ANY (...)` ser sobre o array, não sobre as linhas de um sub-SELECT. */
// the pg client / transaction the write runs on (only `query` is used)
interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> // pg rows are untyped
}

export const MY_PROJECT_IDS_SQL = '(SELECT ai_prism.aip_my_project_ids())::bigint[]'

/** Trecho de SQL: a coluna `projectCol` é um projeto de que o chamador é membro. */
export function memberOfProjectSql(projectCol: string): string {
  return `${projectCol} = ANY (${MY_PROJECT_IDS_SQL})`
}

// SH7 (compartilhamento ao vivo, migração 0030): uma conversa PESSOAL também chega a quem recebeu um compartilhamento ao vivo válido, com o
// papel (rank) que ele dá: ler = 1 (view), postar = 2 (edit), reescrever a história e mexer nas configurações = 3 (manage); o dono (o criador)
// é 4 e nunca é uma linha. O conjunto vem de ai_prism.aip_my_live_session_ids(rank), calculado uma vez por comando (InitPlan, ADR-0016) e
// já limitado pelo sharing.maxRole. Uma conversa de PROJETO nunca é alcançada por um compartilhamento ao vivo (D88): só pelos membros.
// Quatro helpers, um por rank, para que cada ponto de chamada diga o que exige (server/routeClassification.ts lista as rotas):
//   sessionAccessSql   1  ler                      sessionPostSql  2  postar turno novo, gravar artefato, tocar a conversa
//   historyWriteSql    3  reescrever a história    sessionSettingsSql  3  título, prompt de sistema, modelo, ferramentas
// O dono ainda é ownSessionSql (4): apagar, mover para um projeto.

/** Subconsulta escalar (um InitPlan): as conversas de compartilhamentos ao vivo válidos onde o chamador tem rank >= `rank`, como bigint[]. */
export const liveSessionIdsSql = (rank: 1 | 2 | 3): string => `(SELECT ai_prism.aip_my_live_session_ids(${rank}))::bigint[]`

/** A sessão `alias` é pessoal e o chamador a alcança por um compartilhamento ao vivo de rank >= `rank`. */
export function liveSessionSql(alias: string, rank: 1 | 2 | 3): string {
  return `(${alias}.project_id IS NULL AND ${alias}.id = ANY (${liveSessionIdsSql(rank)}))`
}

/** A sessão `alias` pode ser LIDA pelo chamador `emailParam` (rank 1): dono, membro do projeto, ou destinatário ao vivo (view ou mais). */
export function sessionAccessSql(alias: string, emailParam: string): string {
  return `((${alias}.project_id IS NULL AND ${alias}.user_email = ${emailParam}) OR ` +
    `(${alias}.project_id IS NOT NULL AND ${memberOfProjectSql(`${alias}.project_id`)}) OR ${liveSessionSql(alias, 1)})`
}

/** A sessão `alias` aceita um turno novo do chamador (rank 2): dono, membro do projeto (qualquer papel: view posta), ou destinatário ao vivo com edit ou mais. */
export function sessionPostSql(alias: string, emailParam: string): string {
  return `((${alias}.project_id IS NULL AND ${alias}.user_email = ${emailParam}) OR ` +
    `(${alias}.project_id IS NOT NULL AND ${memberOfProjectSql(`${alias}.project_id`)}) OR ${liveSessionSql(alias, 2)})`
}

/** A sessão `alias` é DO chamador (criada por ele) e, se num projeto, ele ainda é membro (rank 4). */
export function ownSessionSql(alias: string, emailParam: string): string {
  return `(${alias}.user_email = ${emailParam} AND (${alias}.project_id IS NULL OR ${memberOfProjectSql(`${alias}.project_id`)}))`
}

/**
 * A história JÁ GRAVADA da sessão `alias` pode ser reescrita pelo chamador `emailParam`
 * (editar um prompt, trocar a variante ativa, regenerar uma resposta, responder
 * às perguntas de uma mensagem): numa conversa pessoal, o dono, ou um destinatário ao vivo com
 * manage (rank 3); numa conversa de projeto, manage ou owner (D4: view lê e posta turnos novos,
 * não reescreve o que outro membro escreveu; QA W2-3 r1).
 */
export function historyWriteSql(alias: string, emailParam: string): string {
  return `((${alias}.project_id IS NULL AND ${alias}.user_email = ${emailParam}) OR ` +
    `(${alias}.project_id IS NOT NULL AND ai_prism.aip_project_rank(${alias}.project_id) >= 2) OR ${liveSessionSql(alias, 3)})`
}

/** As configurações da sessão `alias` (título, prompt de sistema, modelo, ferramentas) podem ser mudadas pelo chamador: o criador, ou um destinatário ao vivo com manage (rank 3). */
export function sessionSettingsSql(alias: string, emailParam: string): string {
  return `(${ownSessionSql(alias, emailParam)} OR ${liveSessionSql(alias, 3)})`
}

/** Trecho de SQL: a sessão `sessionCol` (ex.: 'm.session_id') aceita uma gravação de `emailParam` (rank 2: sessionPostSql). */
export function ownedSessionSql(sessionCol: string, emailParam: string): string {
  return `EXISTS (SELECT 1 FROM chat_sessions os WHERE os.id = ${sessionCol} AND ${sessionPostSql('os', emailParam)})`
}


/**
 * Grava as chamadas de tool de UMA mensagem, só se ela estiver numa sessão do
 * chamador. Retorna quantas linhas entraram (0 = mensagem alheia ou inexistente).
 */
export async function insertOwnedToolCalls(
  client: Queryable,
  userEmail: unknown,
  messageId: unknown,
  trace: { id?: unknown; name?: unknown; label?: unknown; args?: unknown; result?: unknown; status?: unknown; durationMs?: unknown; uiResource?: unknown; resultRefs?: unknown; agentMeta?: unknown }[]
): Promise<number> {
  let seq = 0
  let written = 0
  for (const t of trace) {
    const result = await client.query(
      `INSERT INTO chat_tool_calls (message_id, seq, call_id, tool_name, tool_label, arguments, result, status, duration_ms, ui_resource, result_refs, agent_meta)
       SELECT m.id, $2, $3, $4, $5, $6, $7, $8, $9, $11::jsonb, $12::jsonb, $13::jsonb
         FROM chat_messages m
        WHERE m.id = $1 AND ${ownedSessionSql('m.session_id', '$10')}`,
      [
        messageId,
        seq++,
        t.id || null,
        t.name,
        t.label || null,
        JSON.stringify(t.args ?? {}),
        t.result != null ? String(t.result).slice(0, 8000) : null,
        t.status,
        t.durationMs ?? null,
        userEmail,
        // MCP Apps (0016): the staged UI resource of this call, when it had one
        t.uiResource ? JSON.stringify(t.uiResource) : null,
        // item 34 (0035): what the server needs to re-run a Genie answer's query for the full CSV (SQL stays server-side)
        // trimmed to the storage budget here, at write time: a ref can lose its last items but never fails the answer's commit
        (() => {
          const refs = fitRefsToBudget(t.resultRefs)
          return refs ? JSON.stringify(refs) : null
        })(),
        // agents-t11 (0050): the auth descriptor of an A2A call that needs the user's sign-in (the five fields of the card, nothing else)
        (() => {
          const m = persistableAgentMeta(t.agentMeta)
          return m ? JSON.stringify(m) : null
        })(),
      ]
    )
    written += result.rowCount || 0
  }
  return written
}

/**
 * Upsert do embedding de UMA mensagem, só se `messageId` estiver em `sessionId`
 * e a sessão for do chamador. `vectorLiteral` é a forma '[0.1,…]' do pgvector.
 */
export async function upsertOwnedMessageEmbedding(client: Queryable, userEmail: unknown, sessionId: unknown, messageId: unknown, vectorLiteral: unknown): Promise<number> {
  const result = await client.query(
    `INSERT INTO chat_message_embeddings (message_id, session_id, embedding)
     SELECT m.id, m.session_id, $3::vector
       FROM chat_messages m
      WHERE m.id = $1 AND m.session_id = $2 AND ${ownedSessionSql('m.session_id', '$4')}
        -- a temporary chat (W3-6, 0011) is never indexed
        AND NOT EXISTS (SELECT 1 FROM chat_sessions es WHERE es.id = m.session_id AND es.ephemeral)
     ON CONFLICT (message_id) DO UPDATE SET embedding = EXCLUDED.embedding, created_at = NOW()`,
    [messageId, sessionId, vectorLiteral, userEmail]
  )
  return result.rowCount || 0
}

/**
 * Marca como ativa só a variante `messageId` do grupo `variantGroup`, e só nas
 * mensagens das sessões do chamador. Sem o filtro de dono, um `variantGroup`
 * de outro usuário (chute ou vazamento) reativaria as variantes alheias.
 */
export async function activateOwnedVariantGroup(client: Queryable, userEmail: unknown, messageId: unknown, variantGroup: unknown): Promise<number> {
  const result = await client.query(
    `UPDATE chat_messages AS m SET active = (m.id = $1)
      WHERE m.variant_group = $2 AND EXISTS (SELECT 1 FROM chat_sessions os WHERE os.id = m.session_id AND ${historyWriteSql('os', '$3')})`,
    [messageId, variantGroup, userEmail]
  )
  return result.rowCount || 0
}

/**
 * Stores the routing record of a message the caller OWNS (0037), once: the record of a shadow turn whose router answered after the
 * answer committed. Only the session owner's own message, and only while it has no record. Returns how many rows changed.
 */
export async function setOwnedMessageModelRoute(client: Queryable, userEmail: unknown, messageId: unknown, route: unknown): Promise<number> {
  const result = await client.query(
    `UPDATE chat_messages AS m SET model_route = $3::jsonb
      WHERE m.id = $1 AND m.model_route IS NULL AND EXISTS (SELECT 1 FROM chat_sessions os WHERE os.id = m.session_id AND ${ownSessionSql('os', '$2')})`,
    [messageId, userEmail, JSON.stringify(route)]
  )
  return result.rowCount || 0
}

/** Grava o embedding de uma skill: globais (escritas só por admin na rota) ou as do próprio usuário. */
export async function setOwnedSkillEmbedding(client: Queryable, userEmail: unknown, id: unknown, vector: unknown): Promise<number> {
  const result = await client.query(
    `UPDATE skills SET embedding = $2
      WHERE id = $1 AND (scope = 'global' OR (scope = 'user' AND owner_email = $3))`,
    [id, vector, userEmail]
  )
  return result.rowCount || 0
}

/**
 * A conversa Genie do CHAMADOR numa sessão que ele pode usar (D84, migração 0020): a chave é (sessão, space, USUÁRIO), então o
 * membro B de um projeto nunca lê nem continua a conversa do membro A (seria contexto cruzado entre identidades, com o token de B).
 * Uma linha anterior à migração (user_email NULL) é do CRIADOR da sessão. A linha do próprio chamador vale antes da legada.
 * `user_email` da linha é sempre minúsculo (CHECK); o e-mail da sessão fica como foi gravado, então o dono se compara sem lower().
 */

/** Grava a conversa Genie do chamador (sem a sessão, nada). Retorna as linhas gravadas. */
export async function setOwnedGenieConversation(
  client: Queryable,
  userEmail: unknown,
  sessionId: unknown,
  spaceId: unknown,
  conversationId: unknown,
  // SH2: what the context seed sent, recorded ONCE with the row it started (an update or a legacy row never takes it)
  seed?: { source?: unknown; chars?: unknown } | null,
  // SH2: `claimToken` = the claim this write completes; `replaces` = the conversation id this write replaces (Genie lost the old one)
  opts: { claimToken?: string | null; replaces?: string | null } = {}
): Promise<number> {
  // 1) a linha do próprio chamador. Quem escreve é: o dono da reserva (token), ou quem substitui a conversa que leu (`replaces`), ou
  //    quem escreve numa linha sem registro de seed e sem reserva. Uma reserva só é preenchida por quem tem o token dela. Nunca uma chamada sem reserva sobre a conversa que a vencedora
  //    semeou, nem sobre a reserva de outra (a perdedora não guarda a própria conversa Genie: a resposta dela vale, a linha não muda).
  const own = await client.query(
    `UPDATE chat_genie_conversations g SET conversation_id = $4, updated_at = NOW(),
            -- written once: the claim row of a seeded first call takes the record; a later write never replaces it
            seed_source = COALESCE(g.seed_source, $5), seed_chars = COALESCE(g.seed_chars, $6)
      WHERE g.session_id = $1 AND g.space_id = $2 AND g.user_email = lower($3::text)
        AND EXISTS (SELECT 1 FROM chat_sessions s WHERE s.id = g.session_id AND ${sessionPostSql('s', '$3')})
        AND (
          (g.conversation_id LIKE 'claim:%' AND g.conversation_id = 'claim:' || $7::text)
          OR (g.conversation_id NOT LIKE 'claim:%' AND (g.seed_source IS NULL OR g.conversation_id = $8::text))
        )`,
    [sessionId, spaceId, userEmail, conversationId, seed?.source ?? null, seed?.chars ?? null, opts.claimToken ?? null, opts.replaces ?? null]
  )
  if (own.rowCount) return own.rowCount
  // 2) a linha legada do criador (sem usuário) passa a levar o nome dele
  const legacy = await client.query(
    `UPDATE chat_genie_conversations g SET conversation_id = $4, updated_at = NOW(), user_email = lower($3::text)
      WHERE g.session_id = $1 AND g.space_id = $2 AND g.user_email IS NULL
        AND EXISTS (SELECT 1 FROM chat_sessions s WHERE s.id = g.session_id AND s.user_email = $3 AND ${sessionPostSql('s', '$3')})`,
    [sessionId, spaceId, userEmail, conversationId]
  )
  if (legacy.rowCount) return legacy.rowCount
  // 3) a primeira conversa deste usuário neste space (uma corrida com outra chamada dele cai no ON CONFLICT)
  const result = await client.query(
    `INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id, user_email, seed_source, seed_chars)
     SELECT s.id, $2, $4, lower($3::text), $5, $6 FROM chat_sessions s
      WHERE s.id = $1 AND ${sessionPostSql('s', '$3')}
     ON CONFLICT (session_id, space_id, (coalesce(user_email, ''))) DO NOTHING`,
    [sessionId, spaceId, userEmail, conversationId, seed?.source ?? null, seed?.chars ?? null]
  )
  return result.rowCount || 0
}

/** Did the chat already use Genie (a completed `genie__*` or `ask_genie_one` call), by anyone, in any space? Only for a chat the caller may use. */
export async function hasPriorGenieUse(client: Queryable, userEmail: unknown, sessionId: unknown): Promise<boolean> {
  const r = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM chat_tool_calls t
         JOIN chat_messages m ON m.id = t.message_id
         JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$2')}
        WHERE m.session_id = $1 AND t.status = 'ok' AND (left(t.tool_name, 7) = 'genie__' OR t.tool_name = 'ask_genie_one')
     ) AS used`,
    [sessionId, userEmail]
  )
  return r.rows[0]?.used === true
}

/**
 * SH2: the right to seed the caller's FIRST conversation in (session, space). The row is reserved in shared storage BEFORE the
 * auxiliary call, so two app instances (the turn lock is per process) never both seed: the claim is the conversation row itself with
 * conversation_id 'claim:<token>' (no migration; the readers skip it) and updated_at as its time. The one who inserts it wins. A claim is
 * taken over only after `leaseSeconds`, which the caller sets above the longest Genie ask, so a live holder is never overlapped; the holder's
 * final write is conditional on its token, so a late holder cannot replace the taker-over's row either. When the caller
 * cannot reach the session at all there is nothing to contend over: true (the turn itself would 404).
 */
export async function claimGenieSeed(
  client: Queryable,
  userEmail: unknown,
  sessionId: unknown,
  spaceId: unknown,
  { claimToken, leaseSeconds = 360 }: { claimToken: string; leaseSeconds?: number }
): Promise<boolean> {
  if (!claimToken) throw new Error('claimGenieSeed: a claim token is required')
  const won = await client.query(
    `INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id, user_email)
     SELECT s.id, $2, 'claim:' || $4::text, lower($3::text) FROM chat_sessions s
      WHERE s.id = $1 AND ${sessionPostSql('s', '$3')}
     ON CONFLICT (session_id, space_id, (coalesce(user_email, ''))) DO UPDATE
       SET conversation_id = 'claim:' || $4::text, updated_at = NOW()
       WHERE chat_genie_conversations.conversation_id LIKE 'claim:%'
         AND chat_genie_conversations.updated_at < NOW() - make_interval(secs => $5::int)`,
    [sessionId, spaceId, userEmail, claimToken, leaseSeconds]
  )
  if (won.rowCount) return true
  const row = await client.query(
    `SELECT 1 FROM chat_genie_conversations g
       JOIN chat_sessions s ON s.id = g.session_id AND ${sessionPostSql('s', '$3')}
      WHERE g.session_id = $1 AND g.space_id = $2 AND g.user_email = lower($3::text)`,
    [sessionId, spaceId, userEmail]
  )
  return row.rowCount === 0
}

/**
 * Renews the caller's own claim (updated_at = now) so each Genie ask the holder makes (the seeded one, then the plain fallback) has a
 * full lease of its own. False when the claim is no longer the caller's (taken over after a stale lease): the caller then asks plain.
 */
export async function renewGenieSeedClaim(client: Queryable, userEmail: unknown, sessionId: unknown, spaceId: unknown, claimToken: string): Promise<boolean> {
  if (!claimToken) return false
  const r = await client.query(
    `UPDATE chat_genie_conversations g SET updated_at = NOW()
      WHERE g.session_id = $1 AND g.space_id = $2 AND g.user_email = lower($3::text) AND g.conversation_id = 'claim:' || $4::text
        AND EXISTS (SELECT 1 FROM chat_sessions s WHERE s.id = g.session_id AND ${sessionPostSql('s', '$3')})`,
    [sessionId, spaceId, userEmail, claimToken]
  )
  if (r.rowCount) return true
  // no row of the caller's at all (the session is not reachable, the same case claimGenieSeed answers true for): nothing to protect.
  // A row that is not this claim (taken over, or already a conversation) is a lost claim.
  const row = await client.query(
    `SELECT 1 FROM chat_genie_conversations g
       JOIN chat_sessions s ON s.id = g.session_id AND ${sessionPostSql('s', '$3')}
      WHERE g.session_id = $1 AND g.space_id = $2 AND g.user_email = lower($3::text)`,
    [sessionId, spaceId, userEmail]
  )
  return row.rowCount === 0
}

/** Gives the claim back (the ask failed or was cancelled): only THIS caller's claim row (its token), never a real conversation. */
export async function releaseGenieSeedClaim(client: Queryable, userEmail: unknown, sessionId: unknown, spaceId: unknown, claimToken: string): Promise<void> {
  await client.query(
    `DELETE FROM chat_genie_conversations g
      WHERE g.session_id = $1 AND g.space_id = $2 AND g.user_email = lower($3::text) AND g.conversation_id = 'claim:' || $4::text
        AND EXISTS (SELECT 1 FROM chat_sessions s WHERE s.id = g.session_id AND ${sessionPostSql('s', '$3')})`,
    [sessionId, spaceId, userEmail, claimToken]
  )
}

export async function getOwnedGenieConversationId(client: Queryable, userEmail: unknown, sessionId: unknown, spaceId: unknown): Promise<string | null> {
  const r = await client.query(
    `SELECT g.conversation_id FROM chat_genie_conversations g
       JOIN chat_sessions s ON s.id = g.session_id AND ${sessionAccessSql('s', '$3')}
      WHERE g.session_id = $1 AND g.space_id = $2
        AND g.conversation_id NOT LIKE 'claim:%' -- the reservation of a seeded first call that has not answered yet (claimGenieSeed), not a conversation
        AND (g.user_email = lower($3::text) OR (g.user_email IS NULL AND s.user_email = $3))
      ORDER BY g.user_email IS NULL LIMIT 1`,
    [sessionId, spaceId, userEmail]
  )
  return r.rows[0]?.conversation_id || null
}

// ---- the writes of a turn's answer (W2-14) ----
// Client-taking twins of db.js's saveSessionChartCandidates / addMessage /
// createDeck / createSpreadsheet / createDocument: db.js wraps each in its own
// withTx, server/db/turnCommit.js runs them all in ONE transaction. The SQL lives
// only here. Each throws { status: 404 } when the session is not the caller's.

const notFound = () => Object.assign(new Error('sessão não encontrada'), { status: 404 })

/** Most recent chart candidates kept on a session (older ones are trimmed). */
export const MAX_STORED_CHART_CANDIDATES = 40

/**
 * Stores the session's chart candidates (the newest MAX_STORED_CHART_CANDIDATES).
 * The statement text is pinned by server/domains/chat/turn.test.ts's commit-abort probe, which
 * waits on a query starting `UPDATE chat_sessions SET chart_candidates`.
 */
export async function updateOwnedChartCandidates(client: Queryable, userEmail: unknown, sessionId: unknown, state: { nextId: unknown; items: unknown[] }): Promise<void> {
  const trimmed = { nextId: state.nextId, items: state.items.slice(-MAX_STORED_CHART_CANDIDATES) }
  const r = await client.query(`UPDATE chat_sessions SET chart_candidates = $1 WHERE id = $2 AND ${sessionPostSql('chat_sessions', '$3')}`, [
    JSON.stringify(trimmed),
    sessionId,
    userEmail,
  ])
  if (!r.rowCount) throw notFound()
}

/**
 * Inserts a message. `variantGroup` (the original message's id) adds a regenerated
 * variant to an existing slot: the new row becomes the active one and every
 * sibling in that group is deactivated. Without it the row is its own group.
 */
export async function insertOwnedMessage(
  client: Queryable,
  userEmail: unknown,
  msg: {
    sessionId: unknown
    role: unknown
    content: unknown
    attachments?: unknown
    model?: unknown
    promptTokens?: unknown
    completionTokens?: unknown
    blocks?: unknown
    variantGroup?: unknown
    mediaProcessing?: unknown
    intentClassify?: unknown
    reasoning?: unknown
    // the answer's source list (C2, 0018); null/absent for every message without one
    sources?: unknown
    // the UC skills the turn applied: [{ id, name, title, sha256 }] of the pinned version (0028); null for every other message
    ucSkills?: unknown
    // what the turn's model calls cost as the ledger priced them (0032); null for a message without one
    costUsd?: number | null
    // the smart-routing record of the turn (0037): what the router saw and decided; null for every message without one
    modelRoute?: unknown
    // the request (turn) that wrote it (0058): the ledger rows of the turn carry the same id
    turnId?: string | null
  }
): Promise<{ id: string; created_at: unknown; blocks?: readonly unknown[] }> {
  // chat_messages has no user_email of its own — ownership is inherited from the
  // parent session. The INSERT ... SELECT materializes a row only when the target
  // session belongs to the caller, so a client can never inject a message into
  // someone else's thread by passing a guessed (enumerable BIGSERIAL) session id.
  const r = await client.query(
    `INSERT INTO chat_messages (session_id, role, content, attachments, model, prompt_tokens, completion_tokens, blocks, variant_group, media_processing, intent_classify, reasoning, sources, uc_skills, cost_usd, model_route, turn_id)
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $11, $12, $13, $14, $15, $16, $17, $18
     WHERE ${msg.variantGroup == null ? ownedSessionSql('$1', '$10') : `EXISTS (SELECT 1 FROM chat_sessions os WHERE os.id = $1 AND ${historyWriteSql('os', '$10')})`}
     RETURNING id, created_at`,
    [
      msg.sessionId,
      msg.role,
      msg.content,
      msg.attachments || null,
      msg.model || null,
      msg.promptTokens ?? null,
      msg.completionTokens ?? null,
      msg.blocks ? JSON.stringify(msg.blocks) : null,
      msg.variantGroup ?? null,
      userEmail,
      msg.mediaProcessing ? JSON.stringify(msg.mediaProcessing) : null,
      msg.intentClassify ? JSON.stringify(msg.intentClassify) : null,
      msg.reasoning || null,
      Array.isArray(msg.sources) && msg.sources.length ? JSON.stringify(msg.sources) : null,
      Array.isArray(msg.ucSkills) && msg.ucSkills.length ? JSON.stringify(msg.ucSkills) : null,
      typeof msg.costUsd === 'number' && Number.isFinite(msg.costUsd) ? msg.costUsd : null,
      msg.modelRoute ? JSON.stringify(msg.modelRoute) : null,
      msg.turnId ?? null,
    ]
  )
  if (!r.rows.length) throw notFound()
  const id = r.rows[0].id
  if (msg.variantGroup == null) {
    // the row was just inserted by this caller (id from RETURNING): safe by id
    await client.query(`UPDATE chat_messages SET variant_group = $1 WHERE id = $1`, [id])
  } else {
    await activateOwnedVariantGroup(client, userEmail, id, msg.variantGroup)
  }
  // a message is activity: the session's last-activity time moves with it, in
  // the same transaction (the retention sweep, server/retention.js, deletes by
  // it; the sidebar orders by it). Before W2-5 nothing on the message path did.
  await client.query(`UPDATE chat_sessions SET updated_at = NOW() WHERE id = $1 AND ${sessionPostSql('chat_sessions', '$2')}`, [msg.sessionId, userEmail])
  // a chart block is addressed as c:<messageId>:<n> (update_chart, design-charts §R.5): the id only exists now, so it is stamped on the row this call
  // just inserted (by id, as the variant_group above) and on the blocks handed back
  const stamped = Array.isArray(msg.blocks) ? stampChartIds(msg.blocks, id) : null
  if (stamped && stamped !== msg.blocks) await client.query(`UPDATE chat_messages SET blocks = $2 WHERE id = $1`, [id, JSON.stringify(stamped)])
  return { id: String(id), created_at: r.rows[0].created_at, ...(stamped ? { blocks: stamped } : {}) }
}

export async function insertOwnedDeck(client: Queryable, userEmail: unknown, sessionId: unknown, title: unknown, slides: unknown, meta?: unknown): Promise<string> {
  const r = await client.query(
    `INSERT INTO chat_decks (session_id, user_email, title, slides, meta)
     SELECT s.id, $2, $3, $4::jsonb, $5::jsonb FROM chat_sessions s WHERE s.id = $1 AND ${sessionPostSql('s', '$2')}
     RETURNING id`,
    [sessionId, userEmail, title, JSON.stringify(slides), JSON.stringify(meta || {})]
  )
  if (!r.rows.length) throw notFound()
  return String(r.rows[0].id)
}

export async function insertOwnedSpreadsheet(client: Queryable, userEmail: unknown, sessionId: unknown, title: unknown, spec?: unknown): Promise<string> {
  const r = await client.query(
    `INSERT INTO chat_spreadsheets (session_id, user_email, title, spec)
     SELECT s.id, $2, $3, $4::jsonb FROM chat_sessions s WHERE s.id = $1 AND ${sessionPostSql('s', '$2')}
     RETURNING id`,
    [sessionId, userEmail, title, JSON.stringify(spec || {})]
  )
  if (!r.rows.length) throw notFound()
  return String(r.rows[0].id)
}

export async function insertOwnedImage(
  client: Queryable,
  userEmail: unknown,
  sessionId: unknown,
  { prompt, model, volumePath, contentType }: { prompt?: unknown; model?: unknown; volumePath: unknown; contentType?: unknown }
): Promise<string> {
  const r = await client.query(
    `INSERT INTO chat_images (session_id, user_email, prompt, model, volume_path, content_type)
       SELECT s.id, $2, $3, $4, $5, $6 FROM chat_sessions s WHERE s.id = $1 AND ${sessionPostSql('s', '$2')}
       RETURNING id`,
    [sessionId, userEmail, prompt || null, model || null, volumePath, contentType || 'image/png']
  )
  if (!r.rows.length) throw notFound()
  return String(r.rows[0].id)
}

export async function insertOwnedDocument(client: Queryable, userEmail: unknown, sessionId: unknown, title: unknown, markdown?: unknown): Promise<string> {
  const r = await client.query(
    `INSERT INTO chat_documents (session_id, user_email, title, markdown)
     SELECT s.id, $2, $3, $4 FROM chat_sessions s WHERE s.id = $1 AND ${sessionPostSql('s', '$2')}
     RETURNING id`,
    [sessionId, userEmail, title, markdown || '']
  )
  if (!r.rows.length) throw notFound()
  return String(r.rows[0].id)
}
