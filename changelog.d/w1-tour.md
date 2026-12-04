### Added

- **Tour do produto no primeiro acesso.** Na primeira vez que a pessoa entra, um tour de até 7 passos
  destaca elementos reais da tela (novo chat, campo de mensagem, seletor de modelo, artefatos, projetos,
  compartilhar e o menu da conta), com holofote e balão. Funciona só com o teclado (setas, Tab preso no
  balão, Esc sai), tem "Pular tour" em todos os passos e ignora o passo cujo elemento não está na tela
  (barra lateral fechada no celular, sem chat aberto para compartilhar). Sair no meio, pular e concluir
  gravam o estado no servidor por usuário (`not_started`, `skipped`, `completed` e o passo), então outro
  navegador ou outro dispositivo não repete o tour. Em Configurações, Preferências, há "Refazer tour"
  (começa na hora) e "Pular tour". Textos em português, inglês e espanhol.
- **O tour avisa quando não consegue salvar a escolha** (tenta uma segunda vez e mostra um aviso). Cada aba grava
  uma escolha por vez, na ordem dos cliques, e o servidor guarda a última gravação que chegar, sem depender do
  relógio do navegador: um "Refazer tour" lento não desfaz um "Pular tour" posterior, nem com relógios
  diferentes em dois navegadores.
- **`GET` e `PUT /api/tour`**: lê e grava o estado do tour do próprio usuário (sem linha, lê
  `not_started`).

### Deploy notes

- **Migração `0034_user_tour`**: cria `ai_prism.user_tour` (uma linha por usuário, acesso só do
  dono por RLS). Só DDL, idempotente. O `down` apaga a tabela e o tour volta a aparecer para todos
  na próxima subida.
