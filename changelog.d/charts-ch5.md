### Added

- **Gráficos nos slides: o modelo escolhe o tipo e o formato, e o slide guarda só o dado.** No deck HTML o modelo escreve uma figura
  `data-prism-chart` com o mesmo spec v2 do chat (qualquer tipo, mais título com a conclusão, eixos, rótulos, destaque, anotações e
  legenda) em vez de desenhar SVG à mão. O servidor valida o spec pelo mesmo caminho do chat e grava só o atributo canônico; um spec
  que não pode ser desenhado vira uma tabela com os dados. Na pré-visualização, no editor e no documento da exportação o gráfico é
  desenhado com as cores, a tinta e a fonte do design system selecionado (nada é ajustado a um DS específico: a leitura é por papel do
  token, e uma cor de alta/baixa que some no fundo do DS é aproximada da tinta). O editor tira o desenho ao salvar. Decks antigos com
  SVG desenhado à mão não mudam.
- **`update_chart` também edita o gráfico de um slide** (`d:<deck>:<slide>:<n>`): só o atributo daquela figura é reescrito, os dados
  ficam idênticos e o deck vira a versão seguinte pelo mesmo caminho do `update_deck`. Com o deck sendo gerado ou revisado a resposta
  é 409 com a fase, antes de ler qualquer coisa; deck de outro chat, de outra pessoa, apagado ou id malformado dão o mesmo
  "não encontrado".
