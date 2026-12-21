// "Ele não precisa ter visibilidade de que é um job." (the user, design-schedules-jobs.md 14): no user-visible schedules string says
// job, notebook or workflow, in any language. Whole-word, case-insensitive; "trabalho" is the pt translation of job, but 14.2 uses it
// for nothing (the copy says "tarefa"), so it is not banned here: ordinary pt prose may use it.
//
//   node --test client/src/lib/locales/schedules.copy.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'

const BANNED = /\b(jobs?|notebooks?|workflows?)\b/i

test('no schedules string says job, notebook or workflow in pt, en or es', async () => {
  const { PARTS } = (await import('./index.ts')) as unknown as { PARTS: Record<string, Record<string, Record<string, string>>> }
  for (const lang of ['pt', 'en', 'es']) {
    const cat = PARTS[lang]!.schedules
    assert.ok(cat && Object.keys(cat).length > 20, `${lang} has a schedules catalog`)
    for (const [k, v] of Object.entries(cat)) assert.doesNotMatch(v, BANNED, `${lang} ${k}`)
  }
})

test('the guard bites: the pattern matches the three banned words in any case and not their neighbours', () => {
  for (const s of ['a Job', 'the NOTEBOOK', 'workflows run', 'Open the notebook.']) assert.match(s, BANNED)
  for (const s of ['jobless', 'workflowish', 'tarefas', 'trabalho']) assert.doesNotMatch(s, BANNED)
})

test('the D63 hover and the §14.2 anchors are present in the three languages', async () => {
  const { PARTS } = (await import('./index.ts')) as unknown as { PARTS: Record<string, Record<string, Record<string, string>>> }
  assert.equal(PARTS.pt!.schedules!['schedules.off.hover'], 'Agendamentos não foram configurados pelo administrador.')
  assert.equal(PARTS.pt!.schedules!['schedules.activate.title'], 'Ativar agendamentos')
  assert.equal(PARTS.pt!.schedules!['schedules.degraded.title'], 'Agendamentos instáveis')
  for (const lang of ['en', 'es']) assert.ok(PARTS[lang]!.schedules!['schedules.off.hover'])
})

// sched-g-t5 (design-schedules-jobs.md §15.5): the CEO never reads "job", "notebook", "workflow", "workspace", "token" or "OAuth". The whole schedules catalog, the
// grant window's own words (server/domains/schedules/routes/schedulesGrant.ts) are checked in server/domains/schedules/routes/schedulesGrant.test.ts.
const CEO_BANNED = /\b(jobs?|notebooks?|workflows?|workspaces?|tokens?|o-?auth\s*2?)\b/i
const GRANT_KEYS = [
  'schedules.grant.consent', 'schedules.grant.authorizing', 'schedules.grant.confirmWindow', 'schedules.grant.blocked', 'schedules.grant.closed', 'schedules.grant.failed',
  'schedules.grant.mismatch', 'schedules.grant.authorize', 'schedules.grant.done', 'schedules.grant.doneNoNext', 'schedules.grant.viewSchedules', 'schedules.grant.scopeNote',
  'schedules.grant.expiring', 'schedules.grant.renewNow', 'schedules.grant.expired', 'schedules.grant.renew', 'schedules.grant.off', 'schedules.grant.adminNote',
  'schedules.grant.disabled', 'schedules.grant.pausedNote',
  'schedules.grant.expiringOne', 'schedules.grant.renewed', 'schedules.grant.gap.intro', 'schedules.grant.gap.genieSpaces', 'schedules.tool.genie_one', 'schedules.tool.web_search', 'schedules.tool.image_generation', 'schedules.runNotice.unavailable',
]

test('no schedules string says job, notebook, workflow, workspace, token or OAuth (pt, en, es)', async () => {
  const { PARTS } = (await import('./index.ts')) as unknown as { PARTS: Record<string, Record<string, Record<string, string>>> }
  for (const lang of ['pt', 'en', 'es']) for (const [k, v] of Object.entries(PARTS[lang]!.schedules!)) assert.doesNotMatch(v, CEO_BANNED, `${lang} ${k}`)
})

test('the guard bites: the wider pattern matches its words and not their neighbours', () => {
  for (const s of ['your token', 'OAuth app', 'the Workspace', 'o-auth', 'Tokens']) assert.match(s, CEO_BANNED)
  for (const s of ['tokenizer', 'autorização', 'Authorize', 'workspaceless']) assert.doesNotMatch(s, CEO_BANNED)
})

test('the §15.5 copy exists in pt, en and es, and the pt anchors are the design note\'s words', async () => {
  const { PARTS } = (await import('./index.ts')) as unknown as { PARTS: Record<string, Record<string, Record<string, string>>> }
  for (const lang of ['pt', 'en', 'es']) for (const k of GRANT_KEYS) assert.ok(PARTS[lang]!.schedules![k], `${lang} ${k}`)
  const pt = PARTS.pt!.schedules!
  assert.equal(pt['schedules.grant.authorizing'], 'Autorizando…')
  assert.equal(pt['schedules.grant.blocked'], 'Seu navegador bloqueou a janela de autorização.')
  assert.equal(pt['schedules.grant.closed'], 'Não concluímos a autorização. O agendamento está salvo e começa assim que você autorizar.')
  assert.equal(pt['schedules.grant.confirmWindow'], 'Confirme na janela que abriu.')
  assert.equal(pt['schedules.grant.expiring'], 'Sua autorização para agendamentos vence em {days} dias ({date}). Seus agendamentos continuam até lá.')
  assert.equal(pt['schedules.grant.renewed'], 'Autorização renovada até {date}.')
  assert.equal(pt['schedules.grant.gap.intro'], 'Com o {app} fechado, esta pergunta não consegue usar: {tools}. As execuções respondem sem isso.')
  assert.equal(pt['schedules.grant.gap.genieSpaces'], 'Com o {app} fechado, os dados da empresa vêm dos seus espaços do Genie.')
  assert.equal(pt['schedules.runNotice.unavailable'], 'Nesta execução, {tool} não estava disponível porque só funciona com você no {app}.')
  assert.equal(pt['schedules.tool.genie_one'], 'Genie One (dados da empresa)')
  assert.equal(pt['schedules.tool.web_search'], 'busca na web')
  assert.equal(pt['schedules.tool.image_generation'], 'geração de imagem')
  assert.equal(pt['schedules.grant.expired'], 'Seus agendamentos estão pausados porque a autorização venceu. Renove para continuar.')
  assert.equal(pt['schedules.grant.renew'], 'Renovar')
  assert.equal(pt['schedules.grant.renewNow'], 'Renovar agora')
  assert.equal(pt['schedules.turnOff.title'], 'Desativar agendamentos?')
  assert.equal(pt['schedules.turnOff.body'], 'Nenhuma tarefa será executada e a autorização será apagada.')
  assert.equal(pt['schedules.turnOff.confirm'], 'Desativar')
  assert.equal(pt['schedules.grant.consent'], 'Ao agendar, você autoriza o {app} a executar seus agendamentos com as suas permissões, mesmo quando você não estiver online. Você pode desativar quando quiser em Meus agendamentos.')
})

test('every {placeholder} of a grant string is the same set in the three languages', async () => {
  const { PARTS } = (await import('./index.ts')) as unknown as { PARTS: Record<string, Record<string, Record<string, string>>> }
  const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',')
  for (const k of GRANT_KEYS) assert.equal(vars(PARTS.en!.schedules![k]!), vars(PARTS.pt!.schedules![k]!), k), assert.equal(vars(PARTS.es!.schedules![k]!), vars(PARTS.pt!.schedules![k]!), k)
})
