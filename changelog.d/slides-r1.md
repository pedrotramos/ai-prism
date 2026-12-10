### Added

- **Host de renderização de slides no servidor** (`server/slideRender/`): um Chromium headless, iniciado só no primeiro uso, que renderiza um slide offline (toda requisição abortada, política `default-src 'none'`, service workers bloqueados) e devolve o relatório do verificador de slides e, se pedido, o PNG. No máximo 2 páginas ao mesmo tempo, fila de 16 com recusa imediata no 19º trabalho, 10 s por trabalho, fechamento após 5 min parado, reinício após queda com recuo e um disjuntor (3 quedas em 5 min desligam por 10 min). O processo filho não recebe nenhum segredo (só `PATH`, `HOME`, `TMPDIR`, `LANG`, `LD_LIBRARY_PATH` e o caminho de fontes) e o sandbox do Chromium fica ligado. Se o navegador não inicia, `available()` é falso e quem chama recebe um erro claro, sem derrubar nada. Nenhum turno o usa ainda.

### Deploy notes

- Novas dependências de runtime: `playwright-core` 1.65.0 e `@sparticuz/chromium` (x86_64; cerca de 190 MB descompactados em `/tmp` no primeiro uso, só quando a revisão está ligada). O host define `AWS_EXECUTION_ENV` sozinho para descompactar as bibliotecas que o Apps não tem.
- Nova variável `DECK_VISUAL_REVIEW` no `env` do `app.yaml` (`off` por padrão; `check` ou `full` para ligar). Com `off` nada é iniciado. Ver `docs/operations.md` §6.21 (en, pt-BR, es).
