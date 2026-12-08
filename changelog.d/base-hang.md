### Fixed

- **O shard 4/4 do CI não trava mais até o limite de 15 min.** `server/ucSkills/user.turn.test.ts` assumia que algum arquivo
  anterior já tinha migrado o banco `ai_prism`; num shard em que ele corre antes, o `DELETE` do `before` falhava e o `after`
  esperava para sempre o `close` de um servidor que nunca subiu. O teste agora migra o banco por conta própria e o `after`
  não espera um servidor inexistente. Quando o limite do shard estoura, `tests/run.mjs` passa a nomear o arquivo que estava rodando.
