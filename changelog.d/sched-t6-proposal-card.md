### Added

- **Scheduled tasks: ask for one in the chat.** When a message asks for something recurring ("every Monday at 8, summarise the sales"), the assistant proposes it as a card in the answer: the schedule in words, the next run, what it will do, and a notice that each run uses your own access and has a cost. Nothing is saved until you click "Schedule"; "Dismiss" hides the card. If scheduled tasks are not activated yet, the click saves the task paused and opens the activation dialog. A schedule below the shortest interval, or past your maximum, is refused on the card with a reason. The card works on a new answer, a continued one and a regenerated one, in pt, en and es.
- `POST /api/schedules/proposals/accept` takes only the proposal's id. The text, cadence and zone are read from the server's own staged copy in the caller's chat (another user's id is a 404), so what runs is what the card showed. A proposal is single use and expires after 24 hours; overlapping clicks make one schedule (a per-owner lock also holds the maximum). It saves active only with an active bridge, paused otherwise.
- The card shows the whole prompt, and only a request for something recurring ("every Monday, send me…"), not a period word like "weekly", offers the tool. The assistant's `propose_schedule` tool is offered only on a turn that asks for a recurring task, only with `SCHEDULES_ENABLED=1`, and never on a scheduled run. The turn body carries the browser's time zone (`tz`) as the proposal's default.

### Deploy notes

- The per-user maximum and the shortest interval of a proposal come from `SCHEDULES_MAX_PER_USER` (default 10) and `SCHEDULES_MIN_FREQUENCY` (`hourly`, `daily`, `weekly` or `monthly`; default `hourly`) until the admin envelope (T7) takes over.

### Security

- A scheduled-task proposal can only be accepted by the user it was staged for. The assistant's card records the turn's user, accept requires it to match the caller, and a proposal copied into another chat (a forked shared chat) is read-only, shows no Schedule button and answers 404 if accepted. A malformed proposal id gets the same 404 as an unknown or foreign one. The per-user maximum and the shortest interval now come from the admin's envelope.
