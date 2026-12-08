### Changed

- **Listener de rollback com folga sob o limite de 10 MB do Apps.** O `legacy.cjs` (caminho `APPKIT_BOOT=0`) tinha
  1,4 KB de folga sob o gate de 9,5 MB; agora `pdf-parse` e `xlsx` vão para `legacy-vendor-*.cjs` ao lado dele
  (legacy.cjs 9,53 MB → 4,14 MB). Mesmo código, mesmo gate, sem nova dependência; o teste de boot exige pelo menos 2 MB
  de folga.
