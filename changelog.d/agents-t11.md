### Added

- **Login por usuário em agentes A2A (`oauth2-user`, agentes, T11).** Um agente A2A pode usar a conta de cada pessoa em vez de uma
  credencial do app. O administrador cadastra o provedor de login em Configurações → Agentes → Provedores de login (OAuth)
  (`/api/admin/a2a-oauth-providers`, auditado como `a2a_oauth_provider.upsert` e `.delete`): endereços de autorização e de token, ID do
  cliente, escopos e os endereços que podem receber o token (`hostPatterns`). Um segredo do cliente, se o provedor exigir, é só uma
  referência do Unity Catalog (`catalogo.esquema.segredo`); o valor nunca é digitado, gravado nem devolvido. O cadastro do agente
  exige um provedor que exista e cujos endereços incluam o do próprio agente.
- **Cartão "Autorizar" no chat e "Minhas conexões" nas configurações.** Quando o agente responde `auth_required`, a mensagem mostra um
  cartão com o provedor e o motivo; Autorizar abre o provedor em outra janela e, ao voltar, "Tentar novamente" refaz o turno pelo mesmo
  caminho do Retry. Em Configurações → MCP, "Minhas conexões" lista cada provedor, mostra se a pessoa está conectada e permite
  Conectar, Reconectar e Desconectar (apaga os tokens dela). Textos em português, inglês e espanhol.
- A chave que cifra os tokens (`A2A_TOKEN_ENC_KEY`, 32 bytes em base64) vem de um segredo do app; veja
  `bundle/optional/a2a-token-key-secret.yml.example` e o bloco novo em `app.yaml`. O endereço de retorno do provedor é o
  `DATABRICKS_APP_URL` do app (ou `A2A_OAUTH_REDIRECT_BASE`), e aparece na tela do administrador para ser cadastrado no provedor.

### Security

- **Fluxo OAuth com PKCE (S256) e `state` selado (agentes, T11).** O `state` leva o verificador e o e-mail cifrados (AES-256-GCM) e
  vale uma vez, por até 10 minutos, **em todas as réplicas**: o uso é registrado por uma única instrução atômica numa tabela do
  Postgres (`a2a_oauth_states`, só o hash do nonce e a validade; as linhas vencidas são apagadas a cada uso). Só é aceito para a
  mesma pessoa e o mesmo navegador (cookie `HttpOnly`, `SameSite=Lax`, restrito ao caminho do fluxo), e um retorno que não prova
  ser dela (inclusive o `?error=` do provedor) nunca apaga o cookie de um fluxo em andamento. Uma tentativa recusada não chega ao provedor. O redirecionamento volta sempre para um caminho fixo do próprio
  app, só com o id do provedor e um código de um conjunto fixo: nunca token, código ou texto do provedor.
- **O token da pessoa só vai aos endereços do provedor (agentes, T11).** O token OAuth é enviado apenas a hosts que casam com os
  `hostPatterns` do provedor, em https, e um token do Databricks nunca é usado como alternativa. Os tokens ficam cifrados
  (`user_oauth_tokens`, só a própria pessoa lê), são renovados antes de vencer (uma renovação só para chamadas simultâneas) e uma
  renovação recusada pelo provedor desconecta a pessoa apagando **só a versão que ela renovou** (comparar-e-apagar numa instrução):
  uma credencial mais nova salva por outra réplica nunca é apagada. Uma falha passageira mantém a conexão.

### Fixed

- **Autorizar abre a janela e o cartão passa a "aguardando" (agentes, T11).** A janela era aberta com `noopener`, que faz `window.open`
  devolver `null` mesmo quando abriu; o cartão tratava isso como popup bloqueado. Agora abre normalmente e corta o `opener` em seguida.

- **Uma credencial mais nova que expirou durante a corrida nunca é enviada (agentes, T11).** Quando o comparar-e-apagar de uma renovação
  recusada não apaga nada, a credencial mais nova salva por outra réplica passa pela mesma regra de validade (expiração com margem). Se
  expirou, é renovada **uma única vez** com o próprio refresh token, sob as mesmas regras; se isso falha ou não é possível, o agente
  responde `auth_required`. Sem laço, e nenhuma credencial salva nesse meio-tempo é apagada.

### Deploy notes

- A migração 0052 cria `a2a_oauth_states` (o registro compartilhado de uso único do `state`; RLS ENABLE + FORCE, com `.down.sql`). É só DDL, idempotente.

- A migração 0050 acrescenta a coluna `chat_tool_calls.agent_meta` (o aviso "Autorizar" de um agente A2A fica guardado com a chamada, para
  continuar na conversa depois que a resposta termina). É só DDL, idempotente, com `.down.sql`.
- Para usar agentes `oauth2-user`, configure o segredo `A2A_TOKEN_ENC_KEY` (veja `bundle/optional/a2a-token-key-secret.yml.example`) e
  cadastre o endereço de retorno que a tela do administrador mostra no provedor de login.
