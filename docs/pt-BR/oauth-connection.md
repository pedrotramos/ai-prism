<!-- i18n: source=docs/oauth-connection.md source-hash=a3994e76fad75886209e6d969eb84625a3eb9ddd status=current -->
# Conexão OAuth do app (opcional)

[English](../oauth-connection.md) · **Português (Brasil)** · [Español](../es/oauth-connection.md)

> **Planejado para uma versão futura.** O AI Prism 2.0.0 não inclui a conexão OAuth do app: o card de administração, a
> linha no menu da conta e o aviso de budget ficam ocultos, e o app não faz nenhuma requisição a `/api/oauth-connection`.
> Esta página descreve a funcionalidade planejada e não se aplica ao 2.0.0.

O AI Prism funciona por completo sem esta conexão. Ela existe para duas funcionalidades opcionais que precisam do token
Databricks do próprio usuário quando ele não está no app:

- **Agendamentos no horário (offline)**: um agendamento que lê dados da empresa roda no horário marcado, com as
  permissões do dono.
- **Consumo do budget**: mostrar quanto do budget do Unity AI Gateway o usuário já usou.

Sem a conexão, o app fica no **modo sem conexão**: um agendamento que lê dados da empresa roda quando o dono abre o AI
Prism (não no horário), e o menu da conta diz que o budget não aparece, com o motivo. Seus limites continuam valendo no
Unity AI Gateway de qualquer forma. Agendamentos que não usam dados da empresa não mudam.

> **Estado nesta versão:** as duas funcionalidades estão marcadas como *ainda não disponíveis nesta versão* (as flags de
> build `OAUTH_CONNECTION_SUPPORTED` em `shared/oauthConnection.ts` são `false`). O cartão de administração e os avisos
> existem para que o estado seja explícito; as caixas ficam desabilitadas até uma versão futura ligar a funcionalidade.

## O que o administrador decide

Configurações → Administradores → **Conexão OAuth**:

1. O cabeçalho sempre diz que a funcionalidade exige uma integração OAuth (um *custom OAuth app*) criada por um
   **account admin** do Databricks, com o redirect e os escopos mostrados ali.
2. **Habilitar conexão OAuth** é a chave. Desligada é o padrão. Cada funcionalidade tem a própria caixa; uma que esta
   versão não suporta fica desabilitada e diz isso.
3. **Verificar** faz uma chamada ao endpoint de token do workspace com as credenciais do app e um código de autorização
   propositalmente inválido. `invalid_grant` significa que a integração reconheceu o cliente; `invalid_client`
   significa que o client ID ou o secret está errado. Não altera nada e nunca mostra um segredo.
4. A linha de status diz qual caso vale: *desligada*, *incompleta* (o que falta), *inacessível* (um código fixo e o
   horário), *configurada, ainda não verificada* ou *funcionando* (quantos usuários autorizaram ou precisam autorizar de
   novo; nunca quem).

Toda mudança entra na trilha de auditoria de administração (`oauth_connection.update`). Não há verificação em segundo
plano: o status muda só numa chamada real ao token ou quando você aperta Verificar.

## Criando a integração (account admin)

1. No console da conta Databricks, abra **Settings → App connections** e adicione uma **custom app connection**.
2. Faça dela um **cliente confidencial** (com client secret).
3. **Redirect URL:** `https://<url-do-seu-app>/api/oauth-connection/callback`.
4. **Escopos:** `openid`, `email`, `offline_access`, mais os escopos das funcionalidades que você habilitar. O cartão
   lista o conjunto exato que será pedido. Nunca `all-apis`.
   - Agendamentos no horário: `sql`, `dashboards.genie`, `vector-search`, `ai-gateway`.
   - Consumo do budget: `billing`.
5. **Duração do token:** deixe o TTL do access token curto (o padrão da plataforma serve). Os padrões do AI Prism para
   uma autorização offline são **renovação deslizante de 30 dias** e **teto absoluto de 90 dias**, com aviso ao usuário
   **7 dias antes** do teto. Depois disso o usuário autoriza de novo.

## Configurando o app (operador)

Três valores chegam ao app como variáveis de ambiente, vindas de recursos de secret, nunca como literais no `app.yaml`
(veja as entradas comentadas ali e `bundle/optional/oauth-connection.yml.example`):

| Variável | Conteúdo |
|---|---|
| `OAUTH_CONNECTION_CLIENT_ID` | o client ID da integração |
| `OAUTH_CONNECTION_CLIENT_SECRET` | o client secret da integração |
| `AI_PRISM_TOKEN_KEYS` | `k1:<base64 de 32 bytes aleatórios>[,k0:<…>]`: a primeira chave cifra os tokens guardados, todas decifram |

O cartão de administração mostra só se cada um está presente, nunca o valor. Um valor ausente ou malformado aparece como
*incompleta* e todos os usuários ficam no modo sem conexão.

**Trocar o client secret** significa criar uma nova integração (novo client ID e secret) e atualizar as duas variáveis;
todos os usuários autorizam de novo (a autorização antiga pertence ao cliente antigo). Para trocar as chaves de token,
ponha a nova primeiro e mantenha a antiga até os usuários renovarem.

## O que os usuários veem

- Enquanto o administrador não configurou a conexão, os usuários **não veem nenhum elemento de budget**, e a entrada
  Agendamentos (visível para todos) fica desativada, com uma dica ao passar o mouse e ao focar pelo teclado:
  *Agendamentos estão desativados porque o administrador ainda não configurou a conexão OAuth do app.* Todo agendamento
  roda com a credencial do próprio usuário, então sem a conexão nenhum roda.
- Quando a conexão está configurada mas falhando, ou o usuário precisa agir, o menu da conta diz (*Autorizar*,
  *Autorizar de novo*).
- Com a conexão funcionando e uma funcionalidade ligada, uma linha mostra *autorizada* ou *não autorizada* com
  *Autorizar*, *Renovar* ou *Revogar*. Administradores também veem uma linha quando a conexão está habilitada, mas não
  funciona.
- Nada disso está no caminho do login nem do chat: abrir o menu é a única coisa que pede o status, uma vez.
