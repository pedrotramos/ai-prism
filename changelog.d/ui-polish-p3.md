### Fixed

- **O "Result" expandido do Genie One e dos Genie Agents não mostra mais tags HTML cruas.** Os blocos
  `<details><summary>` viram seções recolhíveis de verdade (aninhadas, com teclado e leitor de tela nativos),
  comentários de instrução ao agente somem, e tabelas, listas, código e links continuam pelo renderizador
  de markdown seguro. O conteúdo é filtrado por lista de permissão: `script`, `style`, `img onerror` e demais
  tags são removidos, nunca injetados. Vale para qualquer resultado de ferramenta com o mesmo formato.
