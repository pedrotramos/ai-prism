### Fixed

- **Compartilhar um agente com um grupo de nome longo mostra o erro certo.** O limite de 256 caracteres de um grupo agora
  é medido depois de converter para minúsculas (como o servidor guarda), e o servidor e o diálogo usam a mesma constante.
  Antes, 129 caracteres `İ` passavam no diálogo e o servidor recusava ao salvar.
