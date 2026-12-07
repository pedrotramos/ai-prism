### Added

- **Conexão OAuth do app, opcional, com estado explícito.** O AI Prism passa a ter uma capacidade opcional "conexão
  OAuth" (uma integração OAuth criada por um account admin) que, no futuro, sustenta agendamentos no horário e o
  consumo do budget. Nesta versão as duas funcionalidades ainda não estão disponíveis (flags de build desligadas), e o
  app funciona por inteiro no modo sem conexão. Em Configurações → Administradores há um cartão "Conexão OAuth" que
  diz que a funcionalidade exige a integração, mostra o redirect e os escopos, tem a chave para habilitar, uma caixa
  por funcionalidade (desabilitada com o motivo) e o botão Verificar (uma chamada ao endpoint de token; nunca mostra
  segredo). Enquanto o administrador não configurou a conexão, os usuários não veem nenhum elemento de budget e a entrada Agendamentos fica visível porém desativada, com dica ao passar o mouse e ao focar pelo teclado; quando a conexão está habilitada mas falha, o administrador vê uma linha no menu da conta. Uma única função `capability(email)` decide, nunca lança e
  nunca chama a rede, e não está no caminho do login nem do chat. Novas rotas: `GET /api/oauth-connection`,
  `GET`/`PUT /api/admin/oauth-connection` (auditada como `oauth_connection.update`) e
  `POST /api/admin/oauth-connection/verify` (6 por minuto). A migração `0042_oauth_connection` guarda só a saúde do
  endpoint de token (uma linha, gravada pela função `oauth_connection_report`). Guia: `docs/oauth-connection.md` (EN,
  pt-BR e es).

### Deploy notes

- A migração `0042_oauth_connection` é aditiva e roda sozinha no boot. Para oferecer a conexão no futuro, veja
  `bundle/optional/oauth-connection.yml.example` e as entradas comentadas `OAUTH_CONNECTION_CLIENT_ID`,
  `OAUTH_CONNECTION_CLIENT_SECRET` e `AI_PRISM_TOKEN_KEYS` em `app.yaml`. Sem elas nada muda.
