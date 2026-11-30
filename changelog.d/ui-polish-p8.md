### Fixed

- **O cartão de Membros do projeto não quebra mais em painéis estreitos.** O campo de e-mail/grupo ocupa a largura
  restante (antes encolhia para ~26 px e o botão Adicionar vazava do cartão); os controles quebram em uma
  segunda linha e nada ultrapassa o cartão em 1024, 1440 e 390 px. Na lista, nome e tipo ficam na mesma linha,
  com papel e ações alinhados à direita. O único dono vê "Sair do projeto" desabilitado, com o motivo no tooltip
  (o servidor já recusava com 409). Só a interface mudou; a semântica de compartilhamento é a mesma.
