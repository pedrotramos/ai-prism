### Added

- **A resposta volta depois de recarregar a página (item 27).** O turno agora roda no servidor, e o cliente o
  acompanha: ao abrir (ou recarregar) um chat com um turno em andamento, a resposta reaparece do início, sem
  texto duplicado, e termina normalmente. Uma conexão que cai (rede, aba em segundo plano) reconecta sozinha em
  `GET /api/turns/:id/events?after=<último seq>`, e voltar para a aba (`visibilitychange`) reconecta também. O
  botão de parar chama `POST /api/turns/:id/cancel` e o texto parcial fica salvo. Um turno interrompido pelo
  servidor mostra o aviso "interrompida" com **Continuar**. Textos em pt, en e es.

### Changed

- **O keep-alive do banco para quando o usuário fica ocioso (D52).** A aba visível deixa de chamar
  `GET /api/keepalive` depois de 10 minutos sem entrada (clique, tecla, rolagem, toque), para o Lakebase poder
  suspender com uma aba esquecida aberta; a primeira entrada depois disso volta a chamar na hora.

- **O ping do keep-alive não inicia mais a manutenção (D52).** `GET /api/keepalive` deixou de acionar a manutenção
  preguiçosa (`touchMaintenance()` em `server/middleware/auth.ts`): o app nunca acorda o banco só para limpeza.
  Qualquer outra requisição autenticada continua acionando.
