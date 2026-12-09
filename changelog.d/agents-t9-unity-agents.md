### Added

- **Agentes do Databricks (Model Serving) entram no catálogo de agentes.** Os endpoints de agente que o próprio usuário
  enxerga aparecem como cartões e podem ser chamados no chat com `@`, sempre com a identidade dele (a permissão
  CAN QUERY do Databricks vale; o app nunca usa a própria credencial). Sem permissão, o cartão some por 10 minutos só
  para aquele usuário. Os Agent Services do Unity Catalog ainda não aparecem: o Databricks não oferece como chamá-los.
  O administrador pode desligar a fonte com `agents.unity` na política de ferramentas.
