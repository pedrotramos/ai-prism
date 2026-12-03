### Added

- **Núcleo do roteador de modelo (T3).** Novo cliente System One (`server/systemOne.ts`, nunca lança; um 404
  suspende o endpoint por 10 minutos) e o núcleo do roteador (`server/modelRouter.ts`): duas perguntas
  `choice` (nível de complexidade e nível de raciocínio, conjunto `r1`), limite rígido de 1 s,
  `decideRoute` e `effectiveReasoning` puros e o evento `model_router` sem texto de mensagem. Ainda não está
  ligado a nenhum turno e não muda nenhum comportamento; o roteador de intenção não foi alterado.
