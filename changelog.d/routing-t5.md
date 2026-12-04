### Added

- **Roteamento inteligente no cliente (T5): "Automático" no seletor, o chip "Auto → modelo · nível" e a seção do admin.**
  O seletor de modelo oferece **Automático** só quando `GET /api/models` diz `routing.available` (modo `on` com os três
  níveis ativos); escolhê-lo grava `auto` no `localStorage` e na conversa, e o controle de esforço de raciocínio some (o
  OpenJev escolhe o nível, então o turno não envia `reasoning_effort`). Conversas novas começam em Automático quando o
  roteamento está ligado; uma escolha explícita vale para aquela conversa e nunca passa pelo roteador. Se o admin desliga
  o roteamento com uma conversa em Automático, ela volta ao modelo padrão do catálogo em vez de enviar `auto`.
- **Chip da resposta** "Auto → <modelo> · <nível>" (ou "Padrão" quando o roteador não pediu esforço), com a divulgação do
  custo do roteador ("roteado pelo OpenJev") no mesmo padrão da intenção. Ele aparece ao vivo pelo evento SSE
  `model_route` e, depois do turno, pelo registro `model_route` que só a dona da conversa recebe; sem registro (quem lê
  por compartilhamento ao vivo, modo sombra, respostas antigas) fica o chip comum do modelo.
- **Seção "Roteamento inteligente" na aba Modelos (admin):** modo desligado / sombra / ligado (o "ligado" com selo
  Beta), três seletores com os modelos de chat ativos (Complexo, Equilibrado, Rápido), avisos do `tierStatus` (sem
  definição, modelo desativado, sem imagens) e mensagens claras para o 503 `catalog_unavailable` e para cada código 400.
  Textos em pt, en e es.

### Fixed

- **Uma conversa nova em Automático volta a rotear depois de reaberta.** A primeira mensagem criava a conversa com o
  modelo padrão do catálogo em vez de `auto`; ao reabrir, o cliente restaurava um modelo concreto e os turnos seguintes
  deixavam de passar pelo roteador. Agora `/api/chat` grava `auto` na conversa quando o turno optou por Automático
  (`createSession`); um modelo explícito continua gravando o modelo escolhido.
