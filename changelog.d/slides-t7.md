### Added

- **Revisão visual dos decks** (`server/deckReview.ts`, desligada por padrão: `DECK_VISUAL_REVIEW=off`). Com `check` ou `full`, cada slide gerado é renderizado no host de renderização, verificado pelo verificador de slides e corrigido pelo modelo do próprio deck: a correção só é mantida se a nota melhora de verdade e não traz regra de erro nova; nunca tira nem inventa um número, nunca deriva do texto (Jaccard ≥ 0,85), nunca traz imagem remota e nunca mexe numa imagem do design system (id, `srcset` ou `<source>` do `<picture>`). No modo `full` há ainda uma passada de visão por slide (um defeito grave gera uma correção). O deck nunca é bloqueado: o que não dá para corrigir é entregue e informado (`meta.review`, só contagens). Vale nas 3 rotas do turno (chat, continue, regenerate), no `create_deck`/`update_deck` e na edição por IA do estúdio (`/tweak`, em pré-visualização e ao gravar). Durante a revisão o deck fica em fase `reviewing` (uma gravação manual recebe 409 `deck_busy`); as correções ficam na memória e gravam uma única versão. Eventos novos: `deck_slide_review`, `deck_review_summary`. O resumo (`meta.review`) é resultado do servidor: fica na memória do turno, preso ao conjunto exato de slides revisados, e o commit o anexa só a esse conteúdo; nada que o modelo escreva num bloco vira revisão. Os limites de custo são rígidos (reserva de tokens antes de cada chamada, `max_tokens` limitado ao que resta, prazo da cauda aborta o que está em andamento) e qualquer achado restante deixa a revisão `incomplete`.

### Changed

- As chamadas de modelo da revisão entram no razão de uso com o tipo `deck_review` e contam nos orçamentos. A telemetria `deck_review` leva só contagens e tempos, nunca texto de slide.

### Deploy notes

- Novos limites no `env` (todos com padrão e teto, ver `docs/operations.md` §6.21 em en, pt-BR e es): `DECK_REVIEW_LINT_FIXES` (2), `DECK_REVIEW_VISION_FIXES` (1), `DECK_REVIEW_FIX_CALLS` (24 por deck), `DECK_REVIEW_TAIL_MS` (90000) e `DECK_REVIEW_MAX_TOKENS` (400000 por deck). Com `DECK_VISUAL_REVIEW=off` nada disso é lido.
