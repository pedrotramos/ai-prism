### Added

- **Escolha dos logos da marca entre os arquivos enviados ao design system.** Na aba de ativos do design system, quem pode
  editá-lo (o dono, ou um admin em um design system global) marca qualquer ícone ou imagem enviada como logo, define a
  variante de cada um (colorido, branco/claro ou preto/escuro) e um rótulo opcional, e desmarca quando quiser. Vários logos
  podem ficar marcados. A geração de decks e a referência `data-ds-logo` usam os logos marcados e escolhem a variante que
  contrasta com o fundo do slide; o palpite do importador passa a ser só a sugestão inicial. Design systems antigos, sem
  marcas, continuam usando o logo que já tinham (migração `0017_ds_logo_marks`, coluna `deck_templates.logo_marks`,
  sem preenchimento retroativo). A rota nova é `PATCH /api/deck-templates/:id/logos`, com a mesma regra de edição do `PATCH`
  do design system.
