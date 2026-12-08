### Changed

- **Um único construtor do documento do slide (`shared/slideDocument.ts`).** A prévia, o editor e o quadro de
  exportação do deck HTML agora montam o documento do slide pelo mesmo módulo, que concentra as regras do palco
  1280×720, os tokens e o fallback de ativos. A saída da versão 1 é idêntica, byte a byte, à de antes, então nenhum
  deck existente muda de aparência. O modo `check` acrescenta um CSP que bloqueia qualquer acesso à rede, base para
  as próximas etapas de fidelidade ao design system.

### Fixed

- **Marcadores de lista no .pptx exportado.** Itens de `ul`/`ol` perdiam o marcador na exportação (o texto e o recuo saíam,
  mas sem bolinha ou número). Agora cada item vira um parágrafo com marcador nativo do PowerPoint (`buChar` / `buAutoNum`,
  recuo pendente), respeitando `list-style-type` (inclusive `none`), o nível de aninhamento, o valor do contador do item
  e a cor do `::marker`. O arquivo continua com objetos nativos, sem imagem.
