### Added

- **Roteamento inteligente ligado ao turno (T4), seguro em sombra.** As três rotas que geram um turno (`/api/chat`,
  `/continue` e `/regenerate`) passam pela mesma fiação em `prepareTurn`/`finishTurn`, atrás do modo da política
  (`off`, `shadow`, `on`; `MODEL_ROUTER=off` desliga tudo). Em `on`, uma conversa que escolhe o modelo `auto` roda o
  modelo e o esforço de raciocínio decididos pelo OpenJev (o cliente recebe o evento SSE `model_route` antes do
  primeiro token); um modelo concreto escolhido pelo usuário nunca chama o roteador, e execuções de agentes
  (headless) nunca são roteadas. Em `shadow` (o padrão), todo turno interativo pergunta ao roteador só para medir:
  a decisão nunca é aplicada e o turno não espera pela resposta. Qualquer falha cai no nível Balanced sem campo de
  raciocínio, o comportamento de hoje.
- **Registro do roteamento por resposta** (migração `0037_model_routing`: coluna `chat_messages.model_route`, JSONB,
  só DDL e idempotente; sem tabela nem política novas). `GET /api/sessions/:id/messages` devolve `model_route`
  (modo, rota, `applied`, decisão, status e latência do roteador, tokens). O custo da chamada entra no razão como o
  tipo `model_route` (como `intent_openjev`), descartado se o turno é cancelado, e o `backfill-usage` o inclui. O
  evento `model_router` e o registro não levam o texto da mensagem nem da resposta.

### Changed

- O isolamento entre usuários ganha o caso `model_route` (a outra usuária não lê o registro): `isolation.test.js`
  passa a ter 21 casos e o CI espera `--expect server/isolation.test.js=21`.
