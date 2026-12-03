### Fixed

- **O menu da conta recebe o foco ao abrir pelo avatar da barra lateral recolhida.** Aberto pelo teclado a partir do
  avatar da barra recolhida, o menu fica dentro da gaveta de pré-visualização, que ainda está oculta no primeiro
  quadro da animação; a chamada única de `focus()` caía num elemento oculto e o foco ficava fora do menu.
  Agora o foco é tentado por alguns quadros até entrar no menu. Também estabilizamos o teste e2e do avatar
  recolhido: com o ponteiro sobre a barra, a gaveta cobre o avatar e `click()` esperava para sempre (falhou na CI da
  base); o teste agora cobre o caminho do ponteiro (clique onde a gaveta mostra a linha da conta) e o do teclado.
