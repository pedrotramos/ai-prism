### Added

- **Política de roteamento inteligente de modelos (API do administrador).** Admins podem definir qual modelo de chat atende as
  tarefas Complexas, Equilibradas e Rápidas, e o modo (desligado, sombra ou ligado), por `GET`/`PUT /api/admin/model-routing`.
  A gravação é restrita a administradores, validada (modo, modelo habilitado, modelo de imagem recusado, três níveis
  obrigatórios para ligar), auditada na mesma transação e vale em até 30 s. Sem configuração, o modo é "sombra" (nada muda para
  as pessoas). `MODEL_ROUTER=off` desliga tudo. `GET /api/models` passa a informar `routing` (disponível só com o modo ligado
  e os três níveis em modelos habilitados). A escolha do modelo pelo roteador chega em PRs seguintes.
