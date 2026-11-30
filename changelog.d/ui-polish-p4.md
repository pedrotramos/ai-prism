### Security

- **Logos e ativos de um design system só mudam para quem pode editá-lo.** Cada rota de escrita de ativos e marcas de logo
  (`PATCH /api/deck-templates/:id/logos`, `PATCH /api/deck-templates/:id`, `DELETE /api/deck-templates/:id`) confere o
  dono no servidor e responde 403 para qualquer outra pessoa, sem alterar a linha; a regra existente segue valendo: o dono
  edita o próprio design system e, num design system global, quem é administrador do app também. Quem não pode editar vê
  os logos somente leitura, sem os controles de marcar, variante, rótulo e desmarcar. Testes de rota cobrem dono 200 e
  não dono 403 (inclusive o id do design system de outra pessoa).

### Added

- **Vários design systems globais e um padrão escolhido pelo admin.** Quem é administrador pode compartilhar quantos design
  systems quiser com todos e marcar um deles (a estrela na barra do design system, só para os globais) como o padrão de
  quem ainda não escolheu um; a escolha da própria pessoa sempre vale. O padrão fica em `app_settings`
  (`default_deck_template_id`), é auditado (`template.default`) e só o admin altera (403 para os demais, 400 se não for um
  design system global). Se o padrão é excluído ou volta a ser pessoal, deixa de valer e todos caem no primeiro global,
  sem ficar sem design system. Em Configurações, a etiqueta dos globais passa a dizer "Compartilhado com todos" (antes
  "Padrão da organização", que não fazia sentido com vários) e o padrão aparece como "Padrão dos usuários".

- **O dono de um design system global continua podendo editá-lo.** Quem criou um design system compartilhado com todos (e
  não é mais administrador) agora edita logos, ativos e o próprio design system, e pode excluí-lo: a lista, as consultas e
  as políticas de linha do banco (migração `0024_ds_owner_edits_global`) seguem a mesma regra, dono ou administrador. Só
  administrador troca o escopo de um design system.
- **Padrão sem estado velho.** Atribuir o padrão e tornar o design system pessoal (ou excluí-lo) ao mesmo tempo não deixa
  mais um padrão fantasma que voltava a valer ao compartilhar de novo: as duas operações se serializam na linha do design
  system.

- **Excluir o design system padrão sempre limpa e audita o padrão, e atribuir × excluir não dá mais deadlock.** Antes, só a
  exclusão feita por um administrador limpava o padrão; agora a do dono (não administrador) de um design system global
  também limpa e registra a auditoria. Atribuir, tornar pessoal e excluir seguem uma única ordem de bloqueio (primeiro a
  linha de `app_settings`, depois a do design system), então operações simultâneas se serializam em vez de falhar com 500.
