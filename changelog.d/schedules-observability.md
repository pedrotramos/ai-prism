### Fixed

- **Schedules: the log now proves a scheduled run used the user's grant**: every mint of the offline grant writes one info line with the owner hash (never the e-mail), the grant version before and after, `refreshed` or `reused`, and the elapsed ms; a failed mint writes one warn line with its fixed code. No token, code or key is ever in it. `GET /api/schedules/grant` also reports `lastRefreshedAt` for the owner's own grant.
- **Cost dashboard: no more model calls with an empty `usage_context`**: the model router, the intent router (System One) and the Unity agents `responses` hop now carry the AI Prism `usage_context`, like every other gateway call. A source scan test fails if a gateway call is written without it. An endpoint that rejects the tag is retried once without it.
- **Logs: the schedule engine no longer carries the `request_id` of the request that started it**: each read and each tick runs in a context of its own with its own run id.
