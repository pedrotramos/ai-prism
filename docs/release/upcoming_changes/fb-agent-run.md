### Fixed

- **A Studio run says why a model step failed**: the simplest agent (trigger, model call, reply) failed with only "Algo deu errado (node_failed)". The step and the run panel now show a cause in pt/en/es (`model_not_found`, `model_permission_denied`, `model_rate_limited`, `model_timeout`, `model_bad_request`, `model_error`, and a catalog line for `node_failed`), never the upstream body, host or token.
- **A node with no model picks a model the workspace serves**: the Studio run read the static default without loading the caller's model catalog (the chat does), so it could pick a model that is not offered or not served in the workspace. It now loads the catalog first and skips a default the workspace endpoint list does not contain.
