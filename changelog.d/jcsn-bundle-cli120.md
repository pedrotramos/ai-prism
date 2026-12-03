### Alterado

- **Databricks CLI ≥ 1.20 passa a ser obrigatória (a partir da 2.0.0)**: a partir da 1.20 o único motor de bundle é o
  direct (sem Terraform). O `deploy.sh` e o `deploy.ps1` agora param cedo, com erro claro e sem deployar nada, numa CLI
  mais antiga (1.20 e 1.28 passam; a versão menor é comparada como número). O gate de release roda `bundle plan -o json`,
  não só `bundle validate`. Docs (en, pt-BR, es) e CONTRIBUTING atualizados. Ideia de jcsn13.
