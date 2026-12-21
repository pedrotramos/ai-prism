### Changed

- **Chat turn split into modules, no behaviour change**: `server/domains/chat/turn.ts` is now a barrel (same export names) over `server/domains/chat/turn/` (context, tool definitions, notices, engine, options, cancel, routes, prepare, finish, headless, scheduled). The function bodies moved as they were; `/api/chat` is now `parseChatRequest` + `runChat`. The turn event `send()` is typed with `TurnEvent`.
