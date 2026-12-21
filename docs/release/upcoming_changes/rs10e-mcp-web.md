### Changed

- **MCP and web search code moved to `server/domains/`**: the MCP client, apps, credentials, OAuth connection and routes now live in `server/domains/mcp/`, and web fetch, the search engine and its adapters in `server/domains/web/`. Files were moved with `git mv` and only import paths changed, so there is no behavior change.
