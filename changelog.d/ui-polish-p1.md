### Changed

- **Barra lateral: um botão "Fixar barra lateral" nos dois estados.** No modo que se esconde e aparece ao passar o mouse
  agora há um controle claro para voltar a fixá-la expandida; o mesmo botão (com dica e `aria-pressed`) aparece na barra
  fixada e na barra que aparece ao passar o mouse, funciona pelo teclado e a escolha continua salva.
- **Configurações: a seção Admin não repete mais o selo "Admin".** Fica só o título da seção, com o ícone de escudo.
- **Cabeçalho do chat sem o selo de custo mensal.** O gasto do mês continua na barra lateral; `/cost` abre um painel com o gasto
  do mês, o gasto da conversa por tipo (respostas, imagens...) e os avisos de preço estimado ou sem preço configurado.

### Fixed

- **Os menus de ferramentas, estilo e modelo do compositor não ficam mais cortados no topo.** Na tela de novo chat
  (compositor no meio da página) eles descontam a altura do cabeçalho, viram para baixo quando falta espaço em cima e
  limitam a altura; no celular a folha respeita a altura da tela.

- **`/cost` não reabre o painel de outra conversa.** Se a resposta de `/cost` chega depois de trocar de conversa, ela é
  descartada: o painel (e o aviso de erro) só aparecem na conversa que fez o pedido.
