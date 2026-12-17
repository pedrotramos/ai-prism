### Fixed

- **"Repita a cada hora" now offers a schedule**: the intent classifier can answer `schedule` for any request to repeat or recur something on a cadence (pt, en, es, any verb), and a cadence phrasing opens the classifier even with no artifact or data word. A question about schedules, or a cadence inside the data asked now ("vendas a cada hora"), does not propose one (`server/llm.ts`, `server/blocks.ts`, `server/intentRouter.ts`).
- **The schedule card reads like a person wrote it**: "Agora não" instead of "Dispensar", the frequency "A cada hora", and the next run as "hoje às 15:00 (horário de Brasília)", from Intl in the user's language and the schedule's time zone (`client/src/lib/scheduleUi.ts`).
