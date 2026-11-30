### Changed

- **A busca na web nativa é o motor padrão e o MCP gerenciado da Databricks deixa de aparecer nas listas de MCP.** O `system.ai.web_search`
  é o backend da própria ferramenta nativa; já não é oferecido no seletor de ferramentas nem nas configurações como um MCP à parte.
  MCPs de busca cadastrados pelo time (Tavily, Firecrawl etc.) continuam aparecendo como MCPs normais.
- **Admins escolhem o motor de busca padrão na aba Ferramentas das configurações:** Nativo (padrão) ou um dos MCPs cadastrados no
  catálogo. A escolha é do app inteiro (`app_settings.web_search_engine`, auditada como `web_search.engine`); o botão Web Search do
  compositor, a decisão de cada turno e o Verificar passam a usar o motor escolhido. O kill-switch (`WEB_SEARCH_DISABLED=1`) e
  `WEB_SEARCH_BACKEND=off` continuam valendo, e o custo da busca segue atribuído à mesma ferramenta.
