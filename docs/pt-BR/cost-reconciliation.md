<!-- i18n: source=docs/cost-reconciliation.md source-hash=3d901aa81baee7876c57287a6cd1b98bf2fcba0d status=current -->
# Conciliação de custos: por que os valores divergem e o que cada um conta

[English](../cost-reconciliation.md) · **Português (Brasil)** · [Español](../es/cost-reconciliation.md)

O AI Prism mostra custo em quatro lugares. Três leem a mesma tabela (`usage_ledger`); o quarto
lê as system tables do Databricks e é custo **faturado**, que chega com atraso. Esta página diz o
que cada um conta, para que os números possam ser conciliados. Os números de linha se referem ao
código no momento da escrita.

## As quatro superfícies

| Superfície | Fonte | Janela | Precificação | Exibição |
|---|---|---|---|---|
| **Rodapé da resposta** (`~$0.03` sob a resposta) | `chat_messages.cost_usd`, gravado no commit a partir das linhas `chat` do turno no ledger (`server/turn.ts` `commitTurnAnswer`, `server/usage.ts:156` `turnAnswerCost`). Mensagens antigas (antes da migração 0032) não têm valor e usam uma estimativa do cliente: tokens × preço de lista (`client/src/components/Message.tsx:362`, `CostBadge.tsx:35`). | A própria mensagem, sem janela | Precificação do ledger: leitura de cache 0,1× e escrita 1,25× no Claude, leitura 0,1× no GPT, saída de Gemini/imagem = `total − prompt` (`usage.ts:220-251`). Congelada no momento da chamada. | `fmtCost`: 2 casas, `<$0.01` abaixo de um centavo (`CostBadge.tsx:25`) |
| **Barra lateral "Gasto em <mês>"** | `SELECT SUM(cost_usd) FROM usage_ledger WHERE user_email = $1 AND created_at >= <início do mês>` (`server/db.ts` `usageTotals`, chamado por `usage.ts:447` `getUsageSummary` ← `server/routes/models.ts:173` ← `CostMeter.tsx:38`) | Mês civil do `USAGE_TIMEZONE` (padrão UTC), do dia 1 às 00:00 sem limite superior (`usage.ts:290` `monthWindow`, `usage.ts:314`). Zera no dia 1. | Mesma precificação do ledger | `fmtCost`, 2 casas |
| **Diálogo `/cost`** (esta conversa) | Mesma tabela, `WHERE session_id = $2`, agrupada por `kind` (`usageTotals`) | Toda a vida da conversa (sem janela de mês) | Igual | `fmtCost` |
| **Aba Custos** (admins) | `system.serving.endpoint_usage` ⨝ `system.billing.usage` × `system.billing.list_prices` para IA, mais a infraestrutura com tag (`server/costs.ts:118-160`) | O período escolhido, em datas UTC, até 366 dias (`costs.ts:28`); o dado chega cerca de uma hora após a chamada | DBUs faturadas do endpoint a preço de lista × a fatia de tokens do AI Prism naquele endpoint no dia | `formatUsd`: 2 casas, 4 abaixo de um centavo (`costsData.ts:71`); somas arredondadas a 4 casas no SQL |

## O que o ledger inclui

Toda chamada ao gateway feita por um usuário grava uma linha (`usage.ts:338` `recordUsage`), seja qual for o `kind`:

- `chat`: as chamadas de modelo que produzem respostas (cada rodada de tools, as chamadas por slide de um deck). São as **respostas**.
- Overhead, tudo na barra lateral e no `/cost`, nada no rodapé de uma resposta: `intent` e
  `intent_openjev` (roteador de intenção), `title`, `embedding` (busca e memória), `memory`,
  `media` (transcrição de áudio/vídeo), `image`, `tweak` (edições por IA nos estúdios), `artifact`,
  `asset_label`, `genie_seed`, `web_search` (preço por chamada, sem tokens, `usage.ts:396`), `scheduled`.
- Linhas sem conversa: um primeiro turno que falhou antes de a conversa existir, e as linhas de uma
  conversa depois excluída (`session_id` vira `NULL`, então excluir uma conversa nunca devolve o gasto do mês).
  Estão no mês, em nenhuma conversa.
- Não registrado: um turno cancelado pelo usuário não deixa linha (`usage.ts` `dropTurnUsage`).
- Linhas de modelo sem preço têm `cost_usd NULL`: contam como zero e acendem o aviso "sem preço".
- Linhas `estimated` aproximam os tokens pelo tamanho do texto quando o endpoint não informou (aparece `≈`).

## Por que os números divergiam (causas-raiz)

1. **O rodapé reprecificava os tokens brutos a preço de lista** e ignorava o desconto de cache; um
   turno com muito cache (18k de 20k tokens de prompt em cache) aparecia cerca de 3,6× acima do custo
   do ledger. Somar os rodapés passava da barra lateral. Também perdia os tokens de saída de
   Gemini/imagem que o ledger conta. **Corrigido**: o rodapé é o valor do próprio ledger (`chat_messages.cost_usd`).
2. **Os rodapés deixavam de fora o overhead** (títulos, roteamento, embeddings, busca na web…) que a
   barra lateral inclui. **Corrigido dando nome**: o diálogo e o mês separam *Respostas* e *Overhead*.
3. **Janelas diferentes**: rodapés e `/cost` cobrem toda a vida da conversa; a barra lateral, só o
   mês corrente. Somar rodapés de conversas antigas sempre passa do mês. É por desenho, agora rotulado ("neste mês civil").
4. **Linhas sem sessão e de conversas excluídas** estão no mês, mas em nenhuma conversa (`unattributedUsd`).
5. **A lista do diálogo pulava alguns kinds** (`artifact`, `web_search`, `memory`…), então as linhas
   não fechavam com o total. **Corrigido**: todo kind é listado, o resto como "Outros".
6. **A aba Custos é outra medição**: DBUs faturadas, com uma hora ou mais de atraso, divididas pela
   fatia de tokens entre todos os chamadores do endpoint, e com infraestrutura. É esperado que
   difira do ledger; a aba agora se chama "Faturado (system tables, com atraso)" e explica o motivo.

## A identidade que vale

Para um usuário, no mesmo mês e com o mesmo arredondamento:

- total do mês = Σ das conversas de (respostas + overhead) + sem conversa
- respostas de uma conversa = Σ rodapés das respostas dela (+ o gasto de turnos que falharam)

`server/costCohesion.test.ts` popula um ledger e afirma as duas ao centavo.

## Arredondamento

Tudo é guardado com 6 casas (`NUMERIC(14,6)`) e arredondado **uma única vez, para exibição**, a 2
casas. Somar à mão valores exibidos pode divergir um centavo do total; os totais são somas dos valores sem arredondar.

## Fuso horário

O mês começa à meia-noite local de `USAGE_TIMEZONE` (nome IANA como `America/Sao_Paulo`, padrão
UTC). A aba Custos usa datas UTC. Na virada do mês os dois podem divergir por até um dia.
