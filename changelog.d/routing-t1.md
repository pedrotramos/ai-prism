### Changed

- **The catalog knows the `none` reasoning level (no thinking), from a live probe.** Only the
  models that accepted `none` and stopped reasoning receive it: GPT-6.1 Terra, GPT-6 Luna, GPT-5.6
  Luna/Terra/Sol and Kimi K3 (`reasoning_effort: 'none'`), and Claude Haiku 5.5, Sonnet 5 and Opus 5
  (`thinking: disabled`) and Sonnet 5.5 (`thinking: between_tools`). Omitting `thinking` does not turn
  reasoning off in any Claude, and Opus 5.5 has no way to turn it off. The levels the user chooses (low,
  medium, high) and the body sent to each model do not change; `none` is not accepted coming from the client
  (`server/llm.ts`, `scripts/probe/reasoning-effort.mjs`, `docs/probe/`).
