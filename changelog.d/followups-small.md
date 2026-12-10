### Fixed

- **Compartilhar um agente com um grupo de nome longo mostra o erro certo.** O limite de 256 caracteres de um grupo agora
  é medido depois de converter para minúsculas (como o servidor guarda), e o servidor e o diálogo usam a mesma constante.
  Antes, 129 caracteres `İ` passavam no diálogo e o servidor recusava ao salvar.
- **Um escape de nulo dentro de um comentário CSS não esvazia mais o CSS do slide.** O comentário é inerte, então
  `/* \000000a */` passa; o nulo cru ou escapado fora de um comentário continua derrubando o CSS inteiro.
