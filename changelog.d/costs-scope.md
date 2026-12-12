### Fixed

- **AI costs overestimated on the Costs page and in the `ai-costs` dashboard**: the daily cost of a Model Serving
  endpoint (which covers all callers in the workspace) was attributed 100% to the app whenever it made
  at least one call that day, because the allocation denominator summed only the app's own tokens. Now the
  denominator is the endpoint's total tokens that day, from any caller; the AI value is an
  **estimate** of the app's share (by token proportion). Texts (en, pt-BR, es) and docs updated.
