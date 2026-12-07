### Changed

- **Um único construtor do documento do slide (`shared/slideDocument.ts`).** A prévia, o editor e o quadro de
  exportação do deck HTML agora montam o documento do slide pelo mesmo módulo, que concentra as regras do palco
  1280×720, os tokens e o fallback de ativos. A saída da versão 1 é idêntica, byte a byte, à de antes, então nenhum
  deck existente muda de aparência. O modo `check` acrescenta um CSP que bloqueia qualquer acesso à rede, base para
  as próximas etapas de fidelidade ao design system.
