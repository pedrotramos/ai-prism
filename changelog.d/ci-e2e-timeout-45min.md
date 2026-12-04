### Changed

- **CI: job de E2E com mais folga de tempo**: o limite do job `e2e` (`.github/workflows/ci.yml`) passou de 25 para 45 minutos, porque a suíte (cerca de 777 testes) já levava 23-24 minutos e cada onda de 2.0 adiciona specs. O passo "Upload report" agora tolera execuções canceladas ou com timeout (`continue-on-error`), então um timeout aparece como timeout e não como erro de artefato.
