### Added

- **Documentação dos agentes e ADRs 0020 a 0025 (agentes, T13).** `docs/agents.md` (e as versões em português e espanhol)
  foi reescrita para o que foi entregue: o catálogo unificado com as três origens (Studio, A2A e Unity Gateway) e o selo de
  origem, o Agent Studio (versões imutáveis, painel de execução, nós de aprovação), o compartilhamento por papel e por
  pedido aprovado por um administrador (sem autoaprovação), os agentes A2A com as três estratégias de credencial
  (`databricks-obo`, `oauth2-user`, `app-credential`) e os passos de configuração, incluindo o `GRANT` do segredo no Unity
  Catalog, os agentes do Unity Gateway e a mudança dos agentes agendados para `#/schedules`. Os ADRs registram o catálogo
  único, os grafos versionados compartilhados por papel, as execuções que agem como quem as inicia, as credenciais A2A (D112 e
  as regras de renovação do `oauth2-user`), os agentes Unity e o relógio único da execução. O `CONTRIBUTORS.md` credita as
  ideias de jcsn13.
