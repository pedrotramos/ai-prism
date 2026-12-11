### Added

- **List prices for models come from the AI Gateway.** In the Models tab of settings, the "Buscar preços de lista" button
  queries the gateway's list rates (input and output per 1M tokens), shows per model the current price against the
  list one and only writes when the admin applies the row. When adding a model with no curated price, the cost fields
  come pre-filled with the list price, with the origin indicated (gateway or manual). The lookup is optional and only suggests: it tries the app's service principal and then the admin's token, is all-or-nothing
  on failure (network error, timeout, 401/403, any HTTP error or part of the batch failing: nothing is shown or
  stored), and a response outside the expected format also counts as a failure (strict validation); only a well-formed response can omit a model, which stays as "sem preço de lista" (manual) without affecting the others and writes nothing. The prices charged in the usage ledger only change
  when the admin applies a row (persisted, audited override), so all instances price the same.
  If the gateway refuses or is down, the tab warns and manual entry keeps working. Image models
  and endpoints that are not `databricks-*` remain manual.
