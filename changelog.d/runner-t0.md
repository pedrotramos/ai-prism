### Fixed

- **A varredura de compartilhamentos não disputa mais a trava com o agendador de agentes.** As duas usavam a
  mesma chave de advisory lock (`0x41505234`), então uma pulava a outra quando coincidiam. A varredura agora
  usa `0x41505235` ("APR5"). Todas as chaves de advisory lock do servidor passam a morar em `server/lockKeys.ts`
  (valores inalterados); um teste confere que são distintas e que nenhum outro arquivo de `server/` toma um
  advisory lock com literal, constante local ou expressão.
