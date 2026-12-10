### Changed

- **Cada slide vê o exemplo do design system do seu tipo.** Um slide de capa recebe a capa do design system, um de
  encerramento o encerramento, e assim por diante (no máximo 3 exemplos por slide, até 12 mil caracteres cada). O tipo
  vem do título do cartão, em português, inglês ou espanhol, ou de um rótulo gravado na importação: um design system
  cujos cartões não têm tipo ganha os tipos numa única chamada barata ao importar. O primeiro slide de conteúdo é
  gerado antes (é a âncora de estilo dos outros), e a capa vem logo depois.
- **Um modelo que só varia a superfície mantém a sua.** Quando a capa de um design system é um `body` escuro e os demais
  slides são claros, o slide gerado a partir dessa capa leva o fundo, a cor e o espaçamento do próprio exemplo.

### Added

- **Prompts da revisão visual.** O pedido de correção (achados do verificador mais o HTML do slide, citados como
  dados) e o pedido de visão (inclui o logo claro sobre fundo claro) ficam prontos para o laço de revisão.

### Security

- **O CSS de um modelo de slide não faz o navegador buscar URLs externas.** A superfície que um exemplo do design system
  passa ao slide só aceita valores simples, funções conhecidas (`var`, `calc`, cores, gradientes) e URLs `data:`; `url()`
  escrito com escapes CSS (`u\72l(`), `image-set()`, `src()`, `expression()` e afins são descartados.
- **Um slide não consegue pedir uma imagem externa por uma variável CSS.** A superfície copiada de um exemplo só pode
  usar `var()` com os nomes que o próprio design system define; uma propriedade personalizada (`--x`) cujo valor busca uma
  URL que não é `data:` é removida do slide, do CSS do design system e dos atributos `style`, em qualquer forma HTML (com aspas, sem aspas, em qualquer caixa; nomes e valores lidos com os
  escapes CSS decodificados); e os documentos de slide da versão 2 (visualização, edição e construção ao vivo) só aceitam imagens,
  fontes e mídia `data:`, sem conexões.
- **Referências de caractere HTML não escondem uma URL externa.** Os atributos `style` são decodificados com a tabela
  completa do HTML5 (nomes como `&lpar;` e `&colon;`, as formas antigas sem ponto e vírgula e as numéricas), e uma
  propriedade personalizada que ainda guarda uma referência não decodificada é removida.
- **Caracteres de controle e referências que não decodificam derrubam o atributo `style` inteiro.** Nada é trocado e
  restaurado depois: um atributo `style` com caractere de controle C0 (cru, como `&#1;` ou como escape CSS `\1`) ou com
  uma referência de caractere que não decodifica é removido por completo, e um bloco `<style>` com caractere de controle
  perde todo o seu CSS. Estilos normais (tabulação, quebras de linha, `&quot;`, `&amp;`) ficam idênticos.
- **Escapes CSS seguem o limite da especificação.** Um escape tem no máximo 6 dígitos hexadecimais; `\000000a` é o
  caractere nulo seguido de um `a` literal e também derruba o atributo `style` ou esvazia o bloco `<style>`. O CSS
  gerado dos tokens do design system (inclusive o `@font-face`) passa pela mesma proteção por inteiro.
