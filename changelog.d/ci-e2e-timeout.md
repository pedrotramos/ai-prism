### Changed

- **Job de E2E termina na CI**: o Playwright roda com 4 workers (`E2E_WORKERS` sobrescreve; 1 volta ao modo serial) em vez de 1. A suíte completa cai de cerca de 25 min (o timeout do job) para cerca de 8 min, com os mesmos 675 testes e o mesmo baseline.
