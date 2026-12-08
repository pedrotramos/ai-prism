### Fixed

- **Um turno que só cria um deck não mostra mais "Unity Catalog".** O passo de qualquer ferramenta sem família
  conhecida (como `create_deck`) caía em "Unity Catalog" e ganhava o chip e o ícone dele. Agora só as ferramentas
  `uc__*` são Unity Catalog; as de artefato (deck, documento, planilha) mostram o ícone do artefato, uma
  ferramenta desconhecida mostra uma chave inglesa neutra, e nenhuma das duas adiciona chip no cabeçalho
  (`client/src/components/message/logic.ts`).
