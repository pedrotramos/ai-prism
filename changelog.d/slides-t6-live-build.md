### Added

- **Slides montados ao vivo, parte por parte**: cada slide é gerado em streaming e o estúdio mostra o título e depois os blocos à medida que o modelo escreve, em vez de esperar o slide inteiro. O servidor emite `deck_slide_delta` (trechos só-de-acréscimo, no máximo 10 por segundo por slide, passando pelo mesmo sanitizador do slide final); o `deck_slide` final continua sendo a fonte da verdade. O estúdio acompanha o slide em construção até o usuário navegar; depois disso nunca rouba o foco. Vale nas três rotas de turno (chat, continuar e regenerar) e no replay após reconectar.

### Changed

- As chamadas de slide agora usam streaming e prompt caching do gateway; o tipo de uso no ledger (`artifact` ou `chat`) é preservado (`streamChat` passa a respeitar `usageKind`).
