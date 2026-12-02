### Fixed

- **O `databricks bundle deploy` de uma instalação nova não falha mais nos alertas de telemetria.** As descrições dos
  alertas A2 e A7 usavam `${resources.dashboards.ai_prism_telemetry.url}`, que a CLI v1.19.0 não resolve (motor
  direto: `cannot resolve`; Terraform: `Unsupported attribute "url"`) e que o `bundle validate` não detecta. Agora
  o link é montado com `${workspace.host}/sql/dashboardsv3/<id>` (rota do rascunho). Um teste estático passa a recusar referências
  `${resources.*}` fora de uma lista de campos comprovados, e o CI (CLI fixada em 1.28.0) roda `bundle plan` com o
  motor direct quando há credenciais. A documentação de implantação (en, pt-BR, es) informa a faixa de CLI
  suportada (Terraform só até a 1.19), `DATABRICKS_BUNDLE_ENGINE` e a solução para a colisão do nome do warehouse numa reinstalação.
