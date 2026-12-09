> **Status (D105/D106):** no second person took part. User B was replaced by the same person without admin in a throwaway workspace, see `unity-agents.md`. This file is kept for a future run with a real second person, ideally against a workspace that has a real `agent/*` endpoint.

# Run the agents-t0 probe as user B (jose.soares)

You run this on your own machine, with your own login. Nothing here asks for a token to be shared: the script reads your short-lived token in memory only and the result file holds statuses and error codes, never tokens, bodies or your e-mail (a short hash only).

Needs: Node 20+ and the Databricks CLI.

```bash
# 1. log in to the lojinha workspace with your own account (browser sign-in); no special scopes
databricks auth login --host https://fevm-lojinha-do-tio-pedro.cloud.databricks.com --profile lojinha-t0

# 2. get the repo file (or have it sent to you) and run it
node scripts/spikes/unity-agents-probe.mjs --profile lojinha-t0 --out unity-agents-user-b.json

# 3. send back unity-agents-user-b.json
```

Before you run it, the person coordinating must have run `node scripts/spikes/unity-agents-probe.mjs --profile fe-vm-lojinha-do-tio-pedro --fixtures setup` (workspace admin only), which creates `aiprism-t0-open` and `aiprism-t0-closed`. Afterwards they run `--fixtures teardown` from the same directory (or with the same `--out`), which deletes only the endpoints that setup tagged and recorded. The fixtures are deleted at the moment, so the setup step is required.

What to expect (and what to look at in the file):
- `who.isAdmin` must be `false`. If it is `true` the denial test is meaningless: tell us.
- `q.q1_list.fixtures`: whether the closed endpoint is listed for you.
- `q.q2_invoke`: open should end in 401 `CUSTOMER_UNAUTHORIZED` from the upstream provider (authorization passed); closed should be a 403 `PERMISSION_DENIED`.
- `q.q6_scim_me.hasUsersGroup`: should be `true`.
- `q.q5_app`: needs `CAN_USE` on the `ai-prism` app. A 403 or redirect there is also an answer.

Delete the file and the `lojinha-t0` profile entry afterwards if you like (`databricks auth logout --profile lojinha-t0`).
