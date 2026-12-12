### Added

- **Model router core (T3).** New System One client (`server/systemOne.ts`, never throws; a 404
  suspends the endpoint for 10 minutes) and the router core (`server/modelRouter.ts`): two
  `choice` questions (complexity level and reasoning level, set `r1`), a hard 1 s limit,
  pure `decideRoute` and `effectiveReasoning`, and the `model_router` event with no message text. It is not yet
  wired into any turn and changes no behavior; the intent router was not changed.
