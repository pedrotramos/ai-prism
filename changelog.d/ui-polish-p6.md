### Changed

- **Native web search is the default engine and Databricks' managed MCP no longer appears in the MCP lists.** `system.ai.web_search`
  is the backend of the native tool itself; it is no longer offered in the tools picker or in the settings as a separate MCP.
  Search MCPs registered by the team (Tavily, Firecrawl, etc.) keep appearing as normal MCPs.
- **Admins choose the default search engine in the settings Tools tab:** Native (default) or one of the MCPs registered in the
  catalog. The choice applies to the whole app (`app_settings.web_search_engine`, audited as `web_search.engine`); the composer's
  Web Search button, each turn's decision and Verify now use the chosen engine. The kill-switch (`WEB_SEARCH_DISABLED=1`) and
  `WEB_SEARCH_BACKEND=off` still apply, and the search cost stays attributed to the same tool.
- **Review fixes:** the managed search MCP also does not reappear when typing its name in the connections search or in the admin
  catalog suggestions; when the selected engine is provably down, the tools picker shows the notice "Web Search is unavailable
  right now" instead of silently hiding the button; and the engine cache is no longer overwritten by a read started before an
  admin update.
