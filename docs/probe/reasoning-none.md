# Reasoning level `none`: probe note (2026-12-03)

Smart Routing (v2) lets the router ask for "answer directly, no thinking" (`none`). The catalog only sends a
level a model was **probed** with, so this probe decides where `none` exists and what it looks like on the wire.

- Script: `node scripts/probe/reasoning-effort.mjs --profile <profile>` (tiny prompt, `max_tokens` 1024, no tools, no stream).
- Raw results (no tokens, no host): `reasoning-none-probe-2026-12-03.json`, exactly what the script writes (74 calls; every row carries the body it sent as `sent`).
- Rule: a `levels` entry gains `none` only if the endpoint **accepted** it, an **invalid** value was **rejected**
  (the field is validated) and the reasoning **disappeared** (reasoning tokens 0, or no reasoning part).

## Result (model x level: accepted / rejected)

| Model | wire shape | none | minimal | notes |
|---|---|---|---|---|
| GPT-6.1 Terra, GPT-6 Luna, GPT-5.6 Luna / Terra / Sol | openai | accepted (reasoning tokens 0) | rejected | `none` mapped: `reasoning_effort: 'none'` |
| Kimi K3 | openai | accepted (reasoning gone, 8 output tokens vs 1024) | accepted | `none` mapped |
| GPT-6.1 Sol, GPT-6 Astra | openai | rejected 400 | rejected | no `none`; lowest probed level is used |
| Gemini 3.8 Flash | openai (gateway) | rejected 400 | rejected | no `none` |
| GLM-5.3, GLM-5.3 Flash | openai | rejected 400 | accepted | `minimal` is not a router level; not added |
| Claude Haiku 5.5, Sonnet 5, Opus 5 | anthropic | rejected as an effort; `thinking: {type: 'disabled'}` accepted, thinking gone | n/a | `none` mapped to that body |
| Claude Sonnet 5.5 | anthropic | rejected as an effort; `thinking: {type: 'disabled'}` rejected 400, `{type: 'between_tools'}` accepted, thinking gone | n/a | `none` mapped to `between_tools` |
| Claude Opus 5.5 | anthropic | rejected; `disabled` and `between_tools` rejected 400 | n/a | no off switch: no `none` |

The negative control (`invalid` value) was rejected with 400 on every model.

## Consequences in `server/llm.ts`

- **Omitting `thinking` does not disable thinking** on any Claude here (the control request still returned reasoning).
  So the plan's "anthropic: no `thinking` field" mapping does not hold. Each Claude carries the body its endpoint
  accepted (`reasoning.noneFields`); `reasoningFields('anthropic', 'none')` alone returns `{}`.
- `levels` gains `none` on exactly the models in the table above; `supportsReasoning` accepts `none` only then.
- `parseReasoningEffort` and `REASONING_LEVELS` are unchanged: users still choose low, medium or high. `none` is a
  router-only level and is never accepted from a request body.
- Re-run the probe when a model is added or the gateway changes; never add `none` without a new row of evidence.

## Candidate bodies the script sends (the `level` label in each row)

| `level` | body sent (reasoning fields only) | shapes |
|---|---|---|
| `control` | none (field omitted; for Claude this is the "omit `thinking`" candidate) | all |
| `none` | `reasoning_effort: 'none'` | openai |
| `minimal` | `reasoning_effort: 'minimal'` | openai |
| `effort-none` | `thinking: {type: 'adaptive'}`, `output_config: {effort: 'none'}` | anthropic |
| `thinking-disabled` | `thinking: {type: 'disabled'}` | anthropic |
| `between-tools` | `thinking: {type: 'between_tools'}` | anthropic |
| `low` | `thinking: {type: 'adaptive'}`, `output_config: {effort: 'low'}` (thinking-on comparator) | anthropic |
| `invalid` | the shape's field with the value `__invalid__` (negative control) | all |
