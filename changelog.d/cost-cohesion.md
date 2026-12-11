### Fixed

- **Consistent costs across the response footer, sidebar and `/cost`**: each response's footer repriced the raw
  tokens at list price (without the cache discount), so the sum of the chats exceeded the sidebar's
  total. Now the footer shows the value the ledger recorded (`chat_messages.cost_usd`, migration 0032); the `/cost`
  dialog separates **Answers** and **Overhead** (titles, router, embeddings, web search…) and lists every type of
  call. The Costs tab is now called "Faturado (system tables, com atraso)", with a tooltip about the delay.
  New page `docs/cost-reconciliation.md` (en, pt-BR, es).
- **`/cost` shows "Este mês" and "Total do chat"**: the chat's spend within the same window and time zone as the
  sidebar, and the spend over the chat's whole life, labeled. The sum of the "Este mês" chats plus the spend with
  no chat matches the sidebar to the cent, including at the month rollover. Each response's footer is still the cost of that response.
