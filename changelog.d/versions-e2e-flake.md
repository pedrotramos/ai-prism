### Fixed

- **O que se digita (ou envia) antes de a primeira carga terminar não se perde mais.** O compositor já aparece enquanto o boot
  ainda busca o catálogo e a lista de conversas; ao terminar numa rota `#/chat` simples, o boot abria "uma conversa nova" por
  cima: apagava o rascunho digitado nesse meio-tempo e, se a mensagem já tinha sido enviada, zerava a conversa e o id sob a
  resposta em andamento (a trava `streaming` do fechamento do boot é sempre a do primeiro render). Agora o boot preserva o
  rascunho e não reaplica a rota quando um turno já está em andamento (`client/src/app/hooks/useSessions.ts`). Era a causa do
  timeout recorrente do E2E "a refused chat edit shows one live notice" no CI sob carga; testes de regressão em
  `client/e2e/composer.spec.mjs` e `client/e2e/versions.spec.mjs`.
