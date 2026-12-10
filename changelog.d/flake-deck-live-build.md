### Fixed

- **A construção ao vivo do slide e o peek da barra lateral deixam de falhar de forma intermitente.** O quadro ao vivo
  do deck só pintava depois de um "pronto" do iframe, e esse aviso podia se perder quando o template chegava no meio
  da construção e trocava o documento: o slide ficava em branco até o fim. Agora o "pronto" carrega o identificador do
  documento que o enviou e o ouvinte é registrado antes de o iframe carregar. Na barra lateral, o painel recolhido
  continuava capturando o ponteiro enquanto deslizava para fora; um ponteiro que chegasse logo depois de desafixar a
  barra nunca abria (ou perdia) o peek. O painel recolhido agora ignora o ponteiro.
