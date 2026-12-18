### Fixed

- **GPT-6.1 Sol, GPT-6 Astra, GPT-6.1 Terra, GPT-6 Luna and GPT-5.6 now get tools**: the gateway refuses function tools next to a reasoning level on these models and the app used to retry the turn without any tool, so web search and scheduling silently never ran ("I can't look up prices or schedule"). Terra, Luna and GPT-5.6 send `reasoning_effort: none` on tool rounds; Sol and Astra tool rounds go through the Responses API (`server/llm.ts`). The tool loop now logs when a model rejects tools instead of hiding it.

### Changed

- **Recurring requests are recognised far more often (pt-BR, en, es)**: "a cada hora", "toda hora cheia", "hora a hora", "uma vez por hora", "todo dia às 9h", "monitore…", "me avise quando…", "every morning", "cada hora" and a short follow-up to such a request offer the schedule proposal card on their own, whatever the model; the intent classifier can add a yes but no longer vetoes one. Nothing is scheduled without the click on the card.
- **The assistant states its scheduling capability**: on a turn that asks for a recurring task the prompt says it can propose one (so no model claims it cannot), or, when the admin switch is off, that an administrator must enable schedules. Plain turns carry no extra prompt.
- **Web search on live-data questions**: a price, quote or news question registers web search before its first availability check finishes.
