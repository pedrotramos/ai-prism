<!-- i18n: source=docs/cost-reconciliation.md source-hash=813698173bb7d50729b2b5bb0be0d8ee4aadf492 status=current -->
# Conciliação de custos: por que os valores divergem e o que cada um conta

[English](../cost-reconciliation.md) · **Português (Brasil)** · [Español](../es/cost-reconciliation.md)

O AI Prism mostra custo em quatro lugares. Três leem a mesma tabela (`usage_ledger`); o quarto
lê as system tables do Databricks e é custo **faturado**, que chega com atraso. Esta página diz o
que cada um conta, para que os números possam ser conciliados. Os números de linha se referem ao
código no momento da escrita.

## As quatro superfícies

| Superfície | Fonte | Janela | Precificação | Exibição |
|---|---|---|---|---|
| **Rodapé da resposta** (`~$0.03` sob a resposta) | `chat_messages.cost_usd`, gravado no commit a partir das linhas `chat` do turno no ledger (`server/domains/chat/turn.ts:1562` `costUsd: turnAnswerCost(req.usageScope)`, gravado por `server/ownerScopedWrites.ts:404`, lido de volta em `server/db.ts:735` e `:797`). Mensagens antigas (antes da migração 0032) não têm valor e usam uma estimativa do cliente (`client/src/components/Message.tsx:362`, `client/src/components/CostBadge.tsx:35-43` `estimateCost`): `prompt_tokens × in + saída × out` a preço de lista por 1M de tokens, sem desconto de cache e sem as contagens de cache ou de total, porque a mensagem guarda só `prompt_tokens` e `completion_tokens`. | A própria mensagem. O custo de uma resposta não muda com o calendário. | Precificação do ledger (`server/usage.ts:246-251` `costOf`): os tokens em cache fazem parte de `prompt_tokens` e só essa fatia recebe desconto, com as taxas da família (`:222-224` `cacheRates`): Claude lê a 0,1× e escreve a 1,25×, GPT lê a 0,1× e escreve a 1×, qualquer outra família paga preço cheio. Saída cobrada = `max(completion_tokens + image_output_tokens, total_tokens − prompt_tokens)`, com o segundo termo só quando `total_tokens` é diferente de zero (`:235-237` `normalizeUsage`), porque os tokens de raciocínio e de imagem do Gemini chegam fora de `completion_tokens`. Congelada no momento da chamada. | `fmtCost`: `toFixed(2)`, `<$0.01` abaixo de um centavo (`CostBadge.tsx:25-28`) |
| **Barra lateral "Gasto em <mês>"** | `SELECT SUM(cost_usd) … FROM usage_ledger WHERE user_email = $1 AND created_at >= $2` (`server/db.ts:1810-1818`, chamado por `server/usage.ts:447` `getUsageSummary` ← `server/routes/models.ts:173` ← `client/src/components/CostMeter.tsx:38`) | Mês civil do `USAGE_TIMEZONE` (padrão UTC), do dia 1 às 00:00 sem limite superior (`usage.ts:290` `monthWindow`, `usage.ts:314` `usageTimeZone`). Zera no dia 1. | Mesma precificação do ledger | `fmtCost` (2 casas) |
| **Diálogo `/cost`, "Este mês"** (esta conversa) | A mesma tabela e o mesmo `$2`/`since`: `SUM(cost_usd) FILTER (WHERE created_at >= $3)` por conversa (`server/db.ts:1821-1828`, `month_usd` na linha 1823) | **A mesma janela e o mesmo fuso da barra lateral** | Igual | `fmtCost` |
| **Diálogo `/cost`, "Total do chat"** (esta conversa) | A mesma consulta sem a janela: `WHERE user_email = $1 AND session_id = $2 GROUP BY kind` (`server/db.ts:1822-1826`), e suas linhas de Respostas/Overhead/por tipo | A vida inteira da conversa | Igual | `fmtCost` |
| **Aba Custos** (admins) | `system.serving.endpoint_usage` ⨝ `system.billing.usage` × `system.billing.list_prices` para IA, mais a infraestrutura com tag (`server/domains/costs/costs.ts:118-160`, `GET /api/costs` em `server/domains/costs/routes/costs.ts:61`) | O período escolhido, em datas UTC, até 366 dias (`server/domains/costs/costs.ts:28`); o dado chega cerca de uma hora após a chamada | DBUs faturadas do endpoint a preço de lista × (tokens de entrada + saída do AI Prism ÷ todos os tokens de entrada + saída do endpoint no dia, de qualquer chamador) (`server/domains/costs/costs.ts:124`, `:138`, `:164-165`) | `formatUsd`: 2 casas, 4 abaixo de um centavo (`client/src/components/costs/costsData.ts:71-79`); somas arredondadas a 4 casas no SQL (`costs.ts:216`, `:235`) |

## O que o ledger inclui

Toda chamada ao gateway feita por um usuário grava uma linha (`server/usage.ts:338` `recordUsage`), seja qual for o `kind`:

- `chat`: as chamadas de modelo que produzem respostas (cada rodada de tools, as chamadas por slide de um deck). São as **respostas**.
- Overhead, tudo na barra lateral e no `/cost`, nada no rodapé de uma resposta: `intent` e
  `intent_openjev` (roteador de intenção), `title`, `embedding` (busca e memória), `memory`,
  `media` (transcrição de áudio/vídeo), `image`, `tweak` (edições por IA nos estúdios), `artifact`,
  `asset_label`, `genie_seed`, `web_search` (preço por chamada, sem tokens, `usage.ts:396`), `scheduled`.
- Linhas sem conversa: um primeiro turno que falhou antes de a conversa existir, e as linhas de uma
  conversa depois excluída (`session_id` vira `NULL`, então excluir uma conversa nunca devolve o gasto do mês).
  Estão no mês, em nenhuma conversa (`unattributedUsd`, `db.ts:1815`).
- Não registrado: um turno cancelado pelo usuário não deixa linha (`usage.ts:145` `dropTurnUsage`).
- Linhas de modelo sem preço têm `cost_usd NULL`: contam como zero e acendem o aviso "sem preço".
- Linhas `estimated` aproximam os tokens pelo tamanho do texto quando o endpoint não informou (aparece `≈`).

## Por que os números divergiam (causas-raiz)

1. **O rodapé reprecificava os tokens brutos a preço de lista** e ignorava o desconto de cache; um
   turno com muito cache (18k de 20k tokens de prompt em cache) aparecia cerca de 3,6× acima do custo
   do ledger. Somar os rodapés passava da barra lateral. Também perdia os tokens de saída de
   Gemini/imagem que o ledger conta. **Corrigido**: o rodapé é o valor do próprio ledger (`chat_messages.cost_usd`).
2. **Os rodapés deixavam de fora o overhead** (títulos, roteamento, embeddings, busca na web…) que a
   barra lateral inclui. **Corrigido dando nome**: o diálogo e o mês separam *Respostas* e *Overhead*.
3. **Janelas diferentes**: o total de uma conversa cobre toda a vida dela; a barra lateral, só o mês
   corrente. Somar os totais de conversas antigas sempre passa do mês. **Corrigido mostrando os dois,
   rotulados**: o diálogo `/cost` mostra **Este mês** (o gasto da conversa dentro da janela e do fuso
   da barra lateral) e **Total do chat** (a vida inteira). Os rodapés por resposta não têm janela:
   uma resposta custa o que custou.
4. **Linhas sem sessão e de conversas excluídas** estão no mês, mas em nenhuma conversa (`unattributedUsd`).
5. **A lista do diálogo pulava alguns kinds** (`artifact`, `web_search`, `memory`…), então as linhas
   não fechavam com o total. **Corrigido**: todo kind é listado, o resto como "Outros".
6. **A aba Custos é outra medição**: DBUs faturadas, com uma hora ou mais de atraso, divididas pela
   fatia de tokens entre todos os chamadores do endpoint, e com infraestrutura. É esperado que
   difira do ledger; a aba agora se chama "Faturado (system tables, com atraso)" e explica o motivo.

## As identidades que valem

Para um usuário, com a mesma janela, o mesmo fuso e o mesmo arredondamento:

- o total da barra lateral = Σ das conversas do usuário de **Este mês** + o gasto sem conversa do mês;
- o **Total do chat** de uma conversa = suas Respostas + seu Overhead = a soma das linhas por tipo;
- Σ dos rodapés de uma conversa = suas Respostas no **Total do chat** (toda variante regenerada também foi cobrada).

**O Total do chat não deve igualar o mês**: ele inclui os meses anteriores da conversa. Por isso o
diálogo mostra os dois. `server/costCohesion.test.ts` roda turnos reais em `/api/chat`, `/continue` e
`/regenerate`, depois grava linhas atravessando a virada do mês e afirma as três, ao centavo.

## Precisão e arredondamento

- **Guardado**: seis casas. `usage_ledger.cost_usd` é `NUMERIC(14,6)`
  (`server/migrations/0001_baseline.up.sql:435`), `chat_messages.cost_usd` é `NUMERIC(14,6)`
  (`server/migrations/0032_message_cost.up.sql:9`), e o custo do turno é arredondado a seis casas
  uma única vez antes de ser guardado (`server/usage.ts:159`).
- **Somado**: no Postgres, como `float8` (`server/db.ts:1811`, `:1814`, `:1815`, `:1822`, `:1823`),
  nunca a partir de valores arredondados.
- **Exibido**: arredondado **uma única vez**, na borda, a 2 casas (`fmtCost`, `CostBadge.tsx:25-28`; o
  `money` do diálogo, `CostDialog.tsx:14`), com `<$0.01` abaixo de um centavo. A aba Custos usa `formatUsd`
  (2 casas, 4 abaixo de um centavo, `costsData.ts:71-79`).
- Somar à mão valores exibidos pode divergir um centavo do total; os totais são somas dos valores sem arredondar.

## Fuso horário

O mês começa à meia-noite local de `USAGE_TIMEZONE` (nome IANA como `America/Sao_Paulo`, padrão
UTC). A barra lateral e o **Este mês** do diálogo usam o mesmo `since` (`usage.ts:456-457`), então
sempre concordam. A aba Custos usa datas UTC; na virada do mês pode divergir deles por até um dia.
