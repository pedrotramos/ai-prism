# Cost reconciliation: why the figures differ and what each one counts

**English** · [Português (Brasil)](pt-BR/cost-reconciliation.md) · [Español](es/cost-reconciliation.md)

AI Prism shows cost in four places. Three of them read the same table (`usage_ledger`); the
fourth reads the Databricks system tables and is **billed** cost, which arrives late. This page
says what each one counts, so the numbers can be reconciled. Line numbers refer to the code at
the time of writing.

## The four surfaces

| Surface | Source | Window | Priced how | Shown as |
|---|---|---|---|---|
| **Answer footer** (`~$0.03` under a reply) | `chat_messages.cost_usd`, written at commit from the turn's `chat` ledger rows (`server/domains/chat/turn.ts:1562` `costUsd: turnAnswerCost(req.usageScope)`, stored by `server/ownerScopedWrites.ts:404`, read back at `server/db.ts:735` and `:797`). Older messages (before migration 0032) have no value and fall back to a client estimate (`client/src/components/Message.tsx:362`, `client/src/components/CostBadge.tsx:35-43` `estimateCost`): `prompt_tokens × in + output × out` at list price per 1M tokens, with no cache discount and no cache or total token counts, because the message stores only `prompt_tokens` and `completion_tokens`. | The message itself. An answer's cost does not change with the calendar. | Ledger pricing (`server/usage.ts:246-251` `costOf`): cached tokens are part of `prompt_tokens` and only that slice is discounted, at the family's rates (`:222-224` `cacheRates`): Claude reads 0.1× and writes 1.25×, GPT reads 0.1× and writes 1×, every other family full price. Billable output = `max(completion_tokens + image_output_tokens, total_tokens − prompt_tokens)`, the second term only when `total_tokens` is non-zero (`:235-237` `normalizeUsage`), because Gemini reasoning and image tokens arrive outside `completion_tokens`. Frozen when the call happened. | `fmtCost`: `toFixed(2)`, `<$0.01` below one cent (`CostBadge.tsx:25-28`) |
| **Sidebar "Spent in <month>"** | `SELECT SUM(cost_usd) … FROM usage_ledger WHERE user_email = $1 AND created_at >= $2` (`server/db.ts:1810-1818`, called from `server/usage.ts:447` `getUsageSummary` ← `server/routes/models.ts:173` ← `client/src/components/CostMeter.tsx:38`) | The calendar month of `USAGE_TIMEZONE` (default UTC), from day 1 at 00:00 with no upper bound (`usage.ts:290` `monthWindow`, `usage.ts:314` `usageTimeZone`). Resets on the 1st. | Same ledger pricing | `fmtCost` (2 decimals) |
| **`/cost` dialog, "This month"** (this chat) | The same table and the same `$2`/`since`: `SUM(cost_usd) FILTER (WHERE created_at >= $3)` per chat (`server/db.ts:1821-1828`, `month_usd` on line 1823) | **The same window and time zone as the sidebar** | Same | `fmtCost` |
| **`/cost` dialog, "Chat total"** (this chat) | The same query without the window: `WHERE user_email = $1 AND session_id = $2 GROUP BY kind` (`server/db.ts:1822-1826`), and its Answers/Overhead/by-kind lines | The whole life of the chat | Same | `fmtCost` |
| **Costs tab** (admins) | `system.serving.endpoint_usage` ⨝ `system.billing.usage` × `system.billing.list_prices` for AI, plus tagged infrastructure (`server/domains/costs/costs.ts:118-160`, `GET /api/costs` at `server/domains/costs/routes/costs.ts:61`) | The chosen period of UTC dates, up to 366 days (`server/domains/costs/costs.ts:28`); data lands about an hour after the call | The endpoint's billed DBUs at list price × (AI Prism's input + output tokens ÷ all the endpoint's input + output tokens that day, from any caller) (`server/domains/costs/costs.ts:124`, `:138`, `:164-165`) | `formatUsd`: 2 decimals, 4 under one cent (`client/src/components/costs/costsData.ts:71-79`); sums rounded to 4 decimals in SQL (`costs.ts:216`, `:235`) |

## What the ledger includes

Every gateway call made for a user writes one row (`server/usage.ts:338` `recordUsage`), whatever the
`kind`:

- `chat`: the model calls that produce answers (every tool round, the per-slide calls of a deck).
  These are the **answers**.
- Overhead, all in the sidebar and in `/cost`, none in an answer footer: `intent` and
  `intent_openjev` (the intent router), `title`, `embedding` (search and memory), `memory`,
  `media` (audio/video transcription), `image`, `tweak` (AI edits in the studios), `artifact`,
  `asset_label`, `genie_seed`, `web_search` (a per-call price, no tokens, `usage.ts:396`), `scheduled`.
- Rows with no chat: a first turn that failed before its chat existed, and the rows of a chat
  that was later deleted (`session_id` is `SET NULL`, so deleting a chat never refunds the month).
  They are in the month, in no chat (`unattributedUsd`, `db.ts:1815`).
- Not recorded: a turn the user cancelled leaves no row (`usage.ts:145` `dropTurnUsage`).
- Rows of an unpriced model have `cost_usd NULL`: they count as zero and raise the "unpriced" note.
- Rows marked `estimated` approximate the tokens from text length when the endpoint reported none (a `≈` shows).

## Why the numbers disagreed (root causes)

1. **The footer re-priced raw tokens at list price** and ignored the cache discount, so a
   cache-heavy turn (18k of 20k prompt tokens cached) read about 3.6× its ledger cost. Summing
   footers therefore exceeded the sidebar. It also missed the Gemini/image output tokens the ledger
   counts. **Fixed**: the footer is the ledger's own figure (`chat_messages.cost_usd`).
2. **Footers left out overhead** (titles, routing, embeddings, web search…) that the sidebar
   includes. **Fixed by naming it**: the dialog and the month split *Answers* and *Overhead*.
3. **Different windows**: a chat's total covers its whole life, the sidebar only the current
   month. Summing the totals of old chats always exceeds the month. **Fixed by showing both, labelled**:
   the `/cost` dialog shows **This month** (the chat's spend inside the sidebar's window and time
   zone) and **Chat total** (its whole life). Per-answer footers are not windowed: an answer costs
   what it cost.
4. **Session-less and deleted-chat rows** are in the month but in no chat (`unattributedUsd`).
5. **The dialog list skipped some kinds** (`artifact`, `web_search`, `memory`…), so its lines did
   not add up to its total. **Fixed**: every kind is listed, the rest as "Other".
6. **The Costs tab is a different measurement**: billed DBUs, one hour or more late, split by
   token share across every caller of the endpoint, and including infrastructure. It is expected
   to differ from the ledger; the tab is now labelled "Billed (system tables, delayed)" and explains why.

## The identities that hold

For one user, with the same window, time zone and rounding:

- the sidebar total = Σ over the user's chats of the chat's **This month** + the month's session-less spend;
- a chat's **Chat total** = its Answers + its Overhead = the sum of its by-kind lines;
- Σ the answer footers of a chat = its Answers in **Chat total** (every regenerated variant was billed too).

**Chat total is not expected to equal the month**: it includes the chat's earlier months. That is
why the dialog shows both. `server/costCohesion.test.ts` drives real turns on `/api/chat`,
`/continue` and `/regenerate`, then seeds rows across a month boundary and asserts all three, to the cent.

## Precision and rounding

- **Stored**: six decimals. `usage_ledger.cost_usd` is `NUMERIC(14,6)`
  (`server/migrations/0001_baseline.up.sql:435`), `chat_messages.cost_usd` is `NUMERIC(14,6)`
  (`server/migrations/0032_message_cost.up.sql:9`), and the turn's cost is rounded to six decimals
  once before it is stored (`server/usage.ts:159`).
- **Summed**: in Postgres as `float8` (`server/db.ts:1811`, `:1814`, `:1815`, `:1822`, `:1823`),
  never from rounded values.
- **Displayed**: rounded **once**, at the edge, to 2 decimals (`fmtCost`, `CostBadge.tsx:25-28`; the
  dialog's `money`, `CostDialog.tsx:14`) with `<$0.01` below one cent. The Costs tab uses `formatUsd`
  (2 decimals, 4 under one cent, `costsData.ts:71-79`).
- Adding displayed figures by hand can therefore differ by a cent from the total; the totals are sums of the unrounded values.

## Time zone

The month starts at local midnight of `USAGE_TIMEZONE` (an IANA name such as `America/Sao_Paulo`,
default UTC). The sidebar and the dialog's **This month** use the same `since` (`usage.ts:456-457`),
so they always agree. The Costs tab uses UTC dates; around the turn of the month it can disagree with them for up to a day.
