### Security

- **Endurecimento dos projetos antes de qualquer compartilhamento de chats e artefatos (D84; migração
  `0020_sharing_hardening`).** Adicionar um membro a um projeto desclassifica, para ele, os dados que outro
  membro buscou com o próprio token (o Unity Catalog só audita a consulta da primeira pessoa). Agora: mover uma
  conversa para um projeto lista antes as fontes de dados que ela contém (`GET /api/shares/preview`: tipos,
  nomes e contagens, nunca linhas) e exige a confirmação "Entendo que todos do projeto verão esses dados"
  (409 `acknowledgment_required` sem `acknowledge: true`); os resultados brutos das ferramentas
  (`arguments` e `result`) só voltam para quem executou o turno, a menos que o admin ative
  `sharing.sharedToolPayloads = 'all'`; a conversa Genie passa a ser por (sessão, space, usuário), então o
  turno de um membro nunca continua a conversa Genie de outro com o próprio token (uma linha antiga é do
  criador da conversa); o principal de um membro é validado no SCIM com o token de quem adiciona (400
  `invalid_recipient`; SCIM fora do ar = 503 `scim_unavailable`, falha fechada; token sem permissão para
  filtrar o SCIM = aceito como "não verificado"); adicionar, alterar e remover membro e mover ou desanexar uma
  conversa gravam `project.member_add|member_role|member_remove|session_attach|session_detach` em
  `admin_audit` (sem e-mail nem conteúdo); e a chave `app_settings['sharing']` (`PUT /api/admin/settings`,
  `{ sharing: { projects: 'off' } }`) recusa novos membros e novas conversas em projetos com 403
  `sharing_disabled`, sem tirar quem já está. Revisão r1: o mesmo
  critério "só o autor" vale para a View e o contexto do MCP Apps (403 `payload_author_only`), para o recap enviado
  ao modelo (sempre emitido: "executado por outro participante") e para a compactação (resumo de conversa
  compartilhada não leva argumentos nem resultados); a política de auditoria (`aipa_project_audit_insert`) só aceita
  `project:<id>` de um projeto de que quem grava é membro, com `details` de até 2 KB; a validação do SCIM repete a
  consulta exata com o service principal do app quando o token do usuário é negado; a divulgação conta todas as
  variantes de uma resposta; um resumo de compactação feito quando a conversa ainda era pessoal (leva os resultados brutos do dono) deixa de ser lido, como divisor ou no replay do modelo, assim que a conversa entra num projeto (`chat_compactions.payload_free`; a próxima compactação é sem payload); e `app_settings['sharing']` ganha `allowCopy` (padrão ligado). Modelo de ameaças (TB9)
  atualizado em EN, pt-BR e es.

### Added

- **Índices da futura aba de artefatos e colunas do contexto Genie (migração `0020`).** Índices
  `(user_email, updated_at DESC)` em apresentações, planilhas e documentos e `(user_email, created_at DESC)`
  em imagens; `seed_chars` e `seed_source` em `chat_genie_conversations`, ainda sem uso.

### Deploy notes

- **A migração `0020` tem rollback com condição.** O `down` recoloca a chave `(session_id, space_id)` em
  `chat_genie_conversations` e se recusa a rodar enquanto alguma conversa tiver linhas de vários usuários
  para o mesmo space. `node scripts/migrate.mjs down --to 19 --yes` desfaz **todas** as migrações acima de 19, da
  mais nova para a mais antiga, cada uma na própria transação (hoje `0024`, `0021` e `0020`), e as mais novas são
  desfeitas antes de o runner chegar à `0020`: confira antes, com a consulta de só leitura do runbook, que não há
  linhas duplicadas e, se houver, rode `node scripts/migrate.mjs dedupe-genie-conversations` (como dono, fora do
  horário; mantém uma linha por conversa e space, a do criador primeiro, e imprime só contagens). Se o `down` parar
  na `0020`, rode `node scripts/migrate.mjs up` para reaplicar as mais novas e recomece (`docs/operations.md`,
  §6.4). As linhas `project.*` já gravadas em `admin_audit` ficam (a tabela é só de inclusão).
