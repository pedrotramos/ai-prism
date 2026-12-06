### Fixed

- **O smoke (`npm run smoke`, gate G-smoke da CI e smoke pós-deploy) voltou a ler o stream do turno.** Desde que o stream passou a
  numerar os eventos (`id:` no mesmo bloco do `data:`), `scripts/smoke.mjs` e `scripts/load-test.mjs` descartavam todos os quadros e o
  check "chat turn" falhava com "stream sem evento meta com sessionId". Os dois scripts agora leem o bloco pelo leitor compartilhado
  (`shared/sse.ts`), e `server/smoke.script.test.ts` roda o smoke contra o servidor real e o gateway falso dentro da suíte de testes.
