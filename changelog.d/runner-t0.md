### Fixed

- **A varredura de compartilhamentos não disputa mais a trava com o agendador de agentes.** As duas usavam a
  mesma chave de advisory lock (`0x41505234`), então uma pulava a outra quando coincidiam. A varredura agora
  usa `0x41505235` ("APR5"), e um teste confere que toda constante `*_LOCK_KEY` de `server/` é distinta.
