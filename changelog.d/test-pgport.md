### Changed

- **Os testes de banco exigem `PGPORT` explícito em vez de assumir a porta 55432.** Cerca de 70 arquivos de
  teste tinham `env.PGPORT ||= '55432'`, a porta do Postgres de desenvolvimento local (`npm run local:up`), então
  rodar a suíte sem o ambiente certo conectava nesse banco por engano. Agora todos chamam
  `requirePgPort(env)` (`tests/helpers/requirePgPort.mjs`), que lança "PGPORT is not set…" quando a variável
  falta, e `node tests/run.mjs` falha antes de iniciar qualquer arquivo. Um teste varre o código de teste e
  falha se algum voltar a assumir a porta. Quem usa o banco local deve exportar `PGPORT=55432` (CONTRIBUTING
  em en, pt-BR e es atualizado); a CI já publica o serviço nessa porta e agora a declara no passo de testes.
  Só testes: o app e `scripts/local-postgres.sh` não mudam.
