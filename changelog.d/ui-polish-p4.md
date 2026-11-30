### Security

- **Logos e ativos de um design system só mudam para quem pode editá-lo.** Cada rota de escrita de ativos e marcas de logo
  (`PATCH /api/deck-templates/:id/logos`, `PATCH /api/deck-templates/:id`, `DELETE /api/deck-templates/:id`) confere o
  dono no servidor e responde 403 para qualquer outra pessoa, sem alterar a linha; a regra existente segue valendo: o dono
  edita o próprio design system e, num design system global, quem é administrador do app também. Quem não pode editar vê
  os logos somente leitura, sem os controles de marcar, variante, rótulo e desmarcar. Testes de rota cobrem dono 200 e
  não dono 403 (inclusive o id do design system de outra pessoa).
