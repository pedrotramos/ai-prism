### Fixed

- **`databricks bundle deploy` on a fresh install no longer fails on the telemetry alerts.** The descriptions of
  alerts A2 and A7 used `${resources.dashboards.ai_prism_telemetry.url}`, which CLI v1.19.0 does not resolve (direct
  engine: `cannot resolve`; Terraform: `Unsupported attribute "url"`) and which `bundle validate` does not detect. Now
  the link is built with `${workspace.host}/sql/dashboardsv3/<id>` (draft route). A static test now rejects
  `${resources.*}` references outside a list of proven fields, and CI (CLI pinned to 1.28.0) runs `bundle plan` with the
  direct engine when credentials are available. The deployment documentation (en, pt-BR, es) states the supported CLI
  range (Terraform only up to 1.19), `DATABRICKS_BUNDLE_ENGINE` and the workaround for the warehouse name collision on a reinstall.
