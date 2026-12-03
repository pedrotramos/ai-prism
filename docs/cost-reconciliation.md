# Cost reconciliation: why the figures differ and what each one counts

**English** · [Português (Brasil)](pt-BR/cost-reconciliation.md) · [Español](es/cost-reconciliation.md)

AI Prism shows cost in four places. Three of them read the same table (`usage_ledger`); the
fourth reads the Databricks system tables and is **billed** cost, which arrives late. This page
says what each one counts, so the numbers can be reconciled. Line numbers refer to the code at
the time of writing.

## The four surfaces

| Surface | Source | Window | Priced how | Shown as |
|---|---|---|---|---|
| **Answer footer** (`~$0.03` under a reply) | `chat_messages.cost_usd`, written at commit from the turn's `chat` ledger rows (`server/turn.ts` `commitTurnAnswer`, `server/usage.ts:156` `turnAnswerCost`). Older messages (before migration 0032) have no value and fall back to a client estimate: tokens × list price (`client/src/components/Message.tsx:362`, `CostBadge.tsx:35`). | The message itself, no window | Ledger pricing: cache reads 0.1× and writes 1.25× on Claude, 0.1× reads on GPT, Gemini/image output = `total − prompt` (`usage.ts:220-251`). Frozen when the call happened. | `fmtCost`: 2 decimals, `<$0.01` below one cent (`CostBadge.tsx:25`) |
| **Sidebar "Spent in <month>"** | `SELECT SUM(cost_usd) FROM usage_ledger WHERE user_email = $1 AND created_at >= <month start>` (`server/db.ts` `usageTotals`, called from `usage.ts:447` `getUsageSummary` ← `server/routes/models.ts:173` ← `CostMeter.tsx:38`) | Calendar month of `USAGE_TIMEZONE` (default UTC), from day 1 00:00 with no upper bound (`usage.ts:290` `monthWindow`, `usage.ts:314`). Resets on the 1st. | Same ledger pricing | `fmtCost`, same 2 decimals |
| **`/cost` dialog** (this chat) | Same table, `WHERE session_id = $2`, grouped by `kind` (`usageTotals`) | The whole life of the chat (no month window) | Same | `fmtCost` |
| **Costs tab** (admins) | `system.serving.endpoint_usage` ⨝ `system.billing.usage` × `system.billing.list_prices` for AI, plus tagged infrastructure (`server/costs.ts:118-160`) | The chosen period of UTC dates, up to 366 days (`costs.ts:28`); data lands about an hour after the call | The endpoint's billed DBUs at list price × AI Prism's share of that endpoint's tokens that day | `formatUsd`: 2 decimals, 4 under one cent (`costsData.ts:71`); sums rounded to 4 decimals in SQL |

## What the ledger includes

Every gateway call made for a user writes one row (`usage.ts:338` `recordUsage`), whatever the
`kind`:

- `chat`: the model calls that produce answers (every tool round, the per-slide calls of a deck).
  These are the **answers**.
- Overhead, all in the sidebar and in `/cost`, none in an answer footer: `intent` and
  `intent_openjev` (the intent router), `title`, `embedding` (search and memory), `memory`,
  `media` (audio/video transcription), `image`, `tweak` (AI edits in the studios), `artifact`,
  `asset_label`, `genie_seed`, `web_search` (a per-call price, no tokens, `usage.ts:396`), `scheduled`.
- Rows with no chat: a first turn that failed before its chat existed, and the rows of a chat
  that was later deleted (`session_id` is `SET NULL`, so deleting a chat never refunds the month).
  They are in the month, in no chat.
- Not recorded: a turn the user cancelled leaves no row (`usage.ts` `dropTurnUsage`).
- Rows of an unpriced model have `cost_usd NULL`: they count as zero and raise the "unpriced" note.
- Rows marked `estimated` approximate the tokens from text length when the endpoint reported none (a `≈` shows).

## Why the numbers disagreed (root causes)

1. **The footer re-priced raw tokens at list price** and ignored the cache discount, so a
   cache-heavy turn (18k of 20k prompt tokens cached) read about 3.6× its ledger cost. Summing footers therefore exceeded the sidebar.
   It also missed the Gemini/image output tokens the ledger counts. **Fixed**: the footer is the
   ledger's own figure (`chat_messages.cost_usd`).
2. **Footers left out overhead** (titles, routing, embeddings, web search…) that the sidebar
   includes. **Fixed by naming it**: the dialog and the month split *Answers* and *Overhead*.
3. **Different windows**: footers and `/cost` cover a chat's whole life, the sidebar only the
   current month. Summing the footers of old chats always exceeds the month. By design, now labelled
   ("this calendar month").
4. **Session-less and deleted-chat rows** are in the month but in no chat (`unattributedUsd`).
5. **The dialog list skipped some kinds** (`artifact`, `web_search`, `memory`…), so its lines did
   not add up to its total. **Fixed**: every kind is listed, the rest as "Other".
6. **The Costs tab is a different measurement**: billed DBUs, one hour or more late, split by
   token share across every caller of the endpoint, and including infrastructure. It is expected
   to differ from the ledger; the tab is now labelled "Billed (system tables, delayed)" and explains why.

## The identity that holds

For one user, in the same month and the same rounding:

- month total = Σ over chats of (answers + overhead) + unattributed
- answers of a chat = Σ answer footers of that chat (+ the spend of any failed turn)

`server/costCohesion.test.ts` seeds a ledger and asserts both to the cent.

## Rounding

Everything is stored with 6 decimals (`NUMERIC(14,6)`) and rounded **once, for display** to 2
decimals. Adding displayed figures by hand can differ by a cent from the total; the totals are
sums of the unrounded values.

## Time zone

The month starts at local midnight of `USAGE_TIMEZONE` (an IANA name such as `America/Sao_Paulo`,
default UTC). The Costs tab uses UTC dates. Around the turn of the month the two can disagree for up to a day.
