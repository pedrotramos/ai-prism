### Fixed

- **Três testes instáveis da CI e o caminho do detector de travamento no macOS.** `keepLease` ganhou `stop.drained()` (e
  `settle` agora resolve quando a renovação em andamento termina), o que torna determinístico o teste "no renewal after
  settle"; o teste E2E do cartão de raciocínio espera o layout assentar antes de clicar e confirma o efeito de cada clique;
  `hangCandidates` compara caminhos resolvidos (`/tmp` e `/private/tmp`), preservando a ambiguidade do diagnóstico.
