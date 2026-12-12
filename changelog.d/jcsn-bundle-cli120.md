### Changed

- **Databricks CLI ≥ 1.20 becomes mandatory (from 2.0.0)**: from 1.20 the only bundle engine is the
  direct one (no Terraform). `deploy.sh` and `deploy.ps1` now stop early, with a clear error and without deploying anything, on an
  older CLI (1.20 and 1.28 pass; the minor version is compared as a number). The release gate runs `bundle plan -o json`,
  not just `bundle validate`. Docs (en, pt-BR, es) and CONTRIBUTING updated. Idea from jcsn13.
