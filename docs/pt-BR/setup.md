<!-- i18n: source=docs/setup.md source-hash=d83e6b302fa043d43b4b4105168644290b8d3d17 status=current -->
# Setup: de um clone limpo a um app rodando

[English](../setup.md) · **Português (Brasil)** · [Español](../es/setup.md)

Este é o caminho único de setup do AI Prism. Ele leva você de uma máquina com nada além de
um terminal até um app que responde no seu próprio workspace Databricks. O repositório não
carrega saída de build: o script de deploy compila o app na sua máquina e o envia, então
você sempre deploya exatamente o código que clonou.

Páginas de referência para o que vem depois do primeiro deploy: [detalhes de onboarding e
deploy](onboarding-deployment.md), [operação](operations.md), [tags de
recurso](tags.md).

## 1. O que você precisa

- **Um workspace Databricks** (AWS, Azure ou GCP) com Unity Catalog, AI Gateway /
  Foundation Model APIs e **Lakebase Autoscaling** disponíveis na região.
- **Node.js 22.18 ou mais novo** e **npm** na máquina que faz o deploy. O build roda
  lá; o workspace nunca compila nada.
- **Databricks CLI 1.20 ou mais nova** (o bundle é verificado na 1.28 e na 1.30).
  `databricks --version` mostra a sua.
- **Python 3** (o script de deploy usa para pequenas edições).
- **Acesso de rede ao registry do npm** (`registry.npmjs.org`) a partir dessa máquina.
- **Permissões** no workspace: criar um Databricks App, um SQL Warehouse, um projeto
  Lakebase e um Job (o bundle cria os quatro) e usar um catálogo do Unity Catalog
  (ver o passo 4).
- **`git`** para clonar o repositório.

## 2. Clonar e autenticar

```bash
git clone https://github.com/pedrotramos/ai-prism.git
cd ai-prism
databricks auth login --host https://<your-workspace-host> --profile <PROFILE>
databricks current-user me -p <PROFILE>
```

O último comando precisa imprimir o seu e-mail. Nenhum host é escrito em lugar algum do
repositório: o workspace é sempre o do profile que você passa com `-p` (ou como primeiro
argumento do `./deploy.sh`).

## 3. Lakebase: o Autoscaling é o padrão

Você não cria o banco à mão. O `./deploy.sh` roda `databricks bundle deploy`, que cria um
projeto **Lakebase Autoscaling** chamado `ai-prism` (um branch `production` e um endpoint
de leitura e escrita `primary`, de 0,5 a 16 CU, escala a zero após 10 minutos sem uso por
padrão). Duas coisas para conferir antes do primeiro deploy:

```bash
databricks postgres list-projects -p <PROFILE>
```

- O comando precisa funcionar (lista vazia é normal). Um erro significa que o Lakebase
  Autoscaling não está disponível para o seu profile ou região; fale com o admin do workspace.
- Se um `bundle destroy` anterior deixou um projeto `ai-prism` em soft-delete, o deploy para
  antes de mudar qualquer coisa e imprime os dois comandos para restaurar ou apagar de vez.
  Ele nunca apaga sozinho.

**Instâncias Provisioned** (`database_instances`) não são criadas por este bundle, e o app
lê a conexão do endpoint Autoscaling que o recurso `lakebase` do app injeta. Trate o
Autoscaling como o caminho suportado.

Para mudar o tempo sem uso, passe `--lakebase-suspend-minutes N` ao script de deploy.

## 4. Catálogo e schema

O app mantém uma UDF Python e um Volume para imagens geradas no Unity Catalog. Por padrão
usa um catálogo chamado `ai_prism` e um schema chamado `default`.

- **Você pode criar catálogos** (`CREATE CATALOG` no metastore): não faça nada, o padrão
  funciona.
- **Você não pode** (metastore compartilhado, a maioria das contas corporativas): escolha
  um catálogo que já exista e onde você tenha `USE CATALOG` e `CREATE SCHEMA`, e passe-o
  como segundo argumento no passo 6. O app cria o schema e o Volume dentro dele.

```bash
databricks catalogs list -p <PROFILE>
```

## 5. Chave do hash de auditoria (recomendado)

Sem chave, a trilha de auditoria de admin guarda hashes de e-mail sem sal, e o app registra
`APP_AUDIT_HASH_KEY is not set` no boot. Com chave, os hashes são com chave e não se
revertem com um dicionário de e-mails. Defina uma vez, antes do primeiro deploy:

```bash
databricks secrets create-scope ai-prism-audit -p <PROFILE>
printf %s "$(openssl rand -base64 48)" | databricks secrets put-secret ai-prism-audit audit-hash-key -p <PROFILE>
cp bundle/optional/audit-hash-key-secret.yml.example bundle/optional/audit-hash-key-secret.yml
export BUNDLE_VAR_audit_hash_key_scope=ai-prism-audit BUNDLE_VAR_audit_hash_key_name=audit-hash-key
```

Depois descomente a entrada `APP_AUDIT_HASH_KEY` (`valueFrom: 'audit-hash-key'`) no
`app.yaml` e faça o deploy no próximo passo, neste mesmo shell (as variáveis exportadas
precisam estar presentes). Fazer isso agora garante que o primeiro evento de auditoria, o
que torna você admin, já saia com chave. Mantenha a mesma chave em todo deploy seguinte:
uma chave nova muda todo hash novo, e hashes gravados antes nunca são re-chaveados. Nunca passe o valor com `--string-value`; ele apareceria no histórico
do shell.

## 6. Deploy

```bash
./deploy.sh <PROFILE> [CATALOG]
```

No Windows: `.\deploy.ps1 <PROFILE> [CATALOG]`. O script confere Node 22 e npm primeiro e
para antes de tocar em qualquer coisa se faltarem ou forem antigos. Depois, em ordem, ele:

1. confere que o projeto Lakebase não está em soft-delete;
2. roda `npm ci --include=dev` e `npm run bundle` (build do client e do servidor; as
   devDependencies são pedidas explicitamente porque o `.npmrc` as omite);
3. roda `databricks bundle deploy` (Lakebase, SQL Warehouse, o app, os dashboards de custo
   e de operação, o job de auto-config) e inicia o app;
4. roda o job de auto-config, que cria o role Postgres do service principal do app, a UDF e
   o Volume, e faz de **você** o primeiro admin;
5. publica o código e roda o smoke test contra a URL do app;
6. aplica os grants de menor privilégio no banco.

É seguro rodar de novo. A primeira execução leva de 10 a 20 minutos (dependências, build,
Lakebase, início do app, smoke). As opções (tags, usage policy, cluster clássico,
`--skip-smoke`) estão em `./deploy.sh --help` e nos [detalhes de onboarding e
deploy](onboarding-deployment.md).

Com escala horizontal (mais de uma instância do app), deixe `EVENTS_POLL_MS` no padrão: é ele que permite a uma aba numa instância saber que uma
execução agendada terminou em outra ([operations §6.23](operations.md#623-eventos-em-tempo-real-210-events_push-events_poll_ms)).

Se preferir os comandos manuais, veja a Opção B dessa página; o passo de build lá são os
mesmos dois comandos.

## 7. Grants do service principal do app

O deploy já dá ao service principal o que ele precisa no Lakebase (role, grants de menor
privilégio, row-level security) e no Unity Catalog (o catálogo, o schema e o Volume que ele
usa). Mantenha assim: **o service principal não deve ter mais que esse mínimo.** Os agentes
agendados rodam hoje com ele, então qualquer tabela extra que você conceder a ele fica
legível por meio de um agendamento.

Os usuários chegam ao app, não aos dados, pela permissão do app: dê ao seu time
**CAN_USE** no app (workspace, Compute, Apps, `ai-prism`, Permissions). O acesso deles aos
dados continua seguindo as próprias permissões do Unity Catalog.

## 8. Primeiro login e o primeiro admin

Abra a URL do app (`databricks apps get ai-prism -p <PROFILE>` imprime) e entre com a mesma
conta que rodou o deploy. O job de auto-config já incluiu essa conta na lista de admins
(`app_admins`), então *Settings* mostra as abas de admin. Para tornar outra pessoa admin,
use *Settings, Administrators*. Se as abas de admin não aparecerem, rode
`databricks bundle run ai_prism_auto_config -p <PROFILE>` de novo.

Depois, como admin: habilite os modelos que seu time deve ver (*Settings, Models*) e
publique o dashboard "AI Prism, Operations" no workspace se quiser.

## 9. Verificar

- [ ] O `./deploy.sh` terminou com `Done: <app URL>` e código 0 (a tabela do smoke diz `All 8 checks passed`).
- [ ] A URL do app abre depois do login do workspace e mostra o chat.
- [ ] `/api/health` responde `200` com `"db":"ok"` (ver [operação](operations.md), seção 1).
- [ ] *Settings* mostra as abas de admin para a conta que fez o deploy.
- [ ] Um modelo está habilitado e uma pergunta de uma linha recebe resposta.
- [ ] `databricks apps get ai-prism -p <PROFILE>` mostra `app_status` `RUNNING` e `compute_status` `ACTIVE`.

## 10. Solução de problemas

| Sintoma | Causa | Correção |
|---|---|---|
| `Node ... is too old` ou `npm not found` | o build precisa de Node 22 ou mais novo nesta máquina | instale o Node 22 (nodejs.org) e rode de novo; nada foi deployado |
| `npm ci failed`, `ETIMEDOUT`, `ENOTFOUND` | a máquina não alcança o registry do npm, ou um proxy o reescreve | confira que `npm config get registry` é `https://registry.npmjs.org/`; atrás de proxy, use `npm config set proxy` / `https-proxy`; não edite o `package-lock.json` |
| `External authorization failed` no chat ou no log do app | o service principal do app não consegue logar no Lakebase (o role dele não foi criado), ou os escopos OAuth do usuário não foram deployados | rode `databricks bundle run ai_prism_auto_config -p <PROFILE>`; deploye pelo bundle (os escopos ficam no `databricks.yml`, em `user_api_scopes`, não no `app.yaml`) |
| `Unable to determine workspace context` | o workspace ou o profile aponta para um workspace que não existe mais, ou o profile não tem host válido | `databricks auth login --host <url> --profile <PROFILE>` de novo; confirme que o workspace ainda existe |
| `workspace_id ... does not match the connected workspace` | `workspace_id` desatualizado no `~/.databrickscfg` | corrija ou remova essa linha do profile e rode de novo |
| O projeto Lakebase está em soft-delete | um `bundle destroy` anterior | o script imprime os comandos de restaurar e de apagar; ele nunca apaga sozinho |
| `CREATE CATALOG` negado | sem permissão neste metastore | passe um catálogo existente como segundo argumento (passo 4) |
| O app abre mas uma mudança de código não tem efeito | o build antigo continua deployado | rode `./deploy.sh <PROFILE>` de novo; ele compila toda vez |
| A página carrega mas a API devolve 404 | as pastas de build não foram enviadas | confirme que o `databricks.yml` ainda tem `sync.include` para `client/dist/**` e `server-dist/**`, e deploye de novo |

Mais sintomas, com os comandos exatos, estão na tabela de problemas dos
[detalhes de onboarding e deploy](onboarding-deployment.md).
