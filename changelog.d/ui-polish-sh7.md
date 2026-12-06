### Added

- **Compartilhamento ao vivo de conversas e artefatos, lado do servidor (migração `0030_live_sharing`).**
  Com `sharing.live` ligado pelo admin (continua desligado por padrão), quem criou uma conversa ou um
  artefato pode compartilhá-la ao vivo com pessoas ou grupos nos papéis `view`, `edit` e `manage`
  (`sharing.maxRole` limita todos eles, no banco e nas rotas). `view` lê; `edit` envia turnos novos
  (`/api/chat`, `/continue`) e salva ou edita artefatos com IA, sempre com o token de quem faz, nas
  linhas de custo dela; `manage` também reescreve a história (regenerar, editar prompt, variantes,
  compactar), muda título, prompt de sistema, modelo e ferramentas, e inclui pessoas até `manage`. Só o
  dono apaga a conversa ou o artefato. Quem tem `view` recebe `403 share_read_only` antes de o stream
  abrir (chat, continue e regenerar), e quem não vê a conversa recebe 404. O banco impõe o mesmo: UPDATE
  de rank 2 em `chat_sessions` e nas mensagens que a própria pessoa enviou, e uma lista de colunas por
  rank no `aipj_session_guard` (edit: `updated_at`, `chart_candidates`; manage soma título, prompt,
  modelo e ferramentas; só o criador muda `user_email`, `project_id`, `ephemeral`, `embedding`). Um
  artefato compartilhado ao vivo exige a revisão base ao salvar (`428 revision_required`), e quem recebe
  só o artefato o abre e edita sem acesso à conversa. "Fazer minha cópia" também vale no modo ao vivo
  (monta a cópia sob o RLS de quem copia). Anexar a um projeto uma conversa com compartilhamento ao vivo
  válido é `409 live_shared`. `GET /api/sessions/:id` traz `share`. `server/routeClassification.ts`
  lista todas as rotas que chegam a uma conversa ou artefato, e um teste falha se uma rota nova não
  estiver nela. Resíduo documentado: a trava de turno (`server/turnLock.ts`) vive só no processo.

### Deploy notes

- Migração `0030_live_sharing` (DDL apenas). O `down` devolve as funções e o guard da 0027 e não apaga
  dados; desligue `sharing.live` antes de reverter.
