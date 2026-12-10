### Fixed

- **O workflow `lakebase-branch.yml` deixa de aparecer como falho em 0 s em todo push.** O `env` do job usava o
  contexto `runner`, que só existe a partir dos steps; o GitHub rejeitava o arquivo inteiro. O diretório de
  evidência agora é definido em um step. O que o workflow faz quando roda de fato não muda.
