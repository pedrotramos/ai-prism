### Changed

- **Every cost figure now adds up.** The month dialog lists the lines of the month (this chat, other chats, deleted chats, scheduled runs, deploy checks, other / no chat); they cover every ledger row once and sum to the displayed total, which is the sidebar's figure to the digit. The chat section shows Answers and one Overhead line that opens into its parts, and the header chip equals its total. One rounding rule everywhere (`shared/costRecon.ts`): one precision per table (2 decimals, raised to 3 or 4 only when a nonzero line would read as zero), lines apportioned to the total by largest remainder, exact amount in the tooltip. No more column of `<$0.01`.
- **Message footers show their whole turn** (answer plus that turn's intent, title, embeddings and web search), with the split in the tooltip. A chat's studio edits and failed or removed messages, which sit on no footer, are named in a note.
- **The sidebar's month line opens the dialog.** It keeps its one line; the whole breakdown lives in the dialog.
- **Unpriced items are named, not shown as $0.00**: web search without a price reads "No price set", and the footnote names it and points to the admin price override or `WEB_SEARCH_PRICE_PER_1K_USD`.
- **The deploy check's spend is labelled** ("Deploy checks"): `npm run smoke` sends `x-prism-usage-context: smoke`, the server tags its ledger rows. It still counts in the month.

### Deploy notes

- Migration 0058 adds `usage_ledger.turn_id`, `context`, `session_ref` and `chat_messages.turn_id` (idempotent, with a down). Rows from before it have no turn (their cost shows in the dialog, not on a footer) and a chat deleted before it lands in "Other / no chat".
