### Changed

- **Chat and turn code moved to `server/domains/chat/`**: the turn engine, runner, leases and lock, blocks, tools, model routing, intent router, compaction, citations, analysis, attachments, archive ingest and the sessions, messages, turns and tools-search routes now live in `server/domains/chat/`. Files were moved with `git mv` and only import paths changed, so there is no behavior change.
