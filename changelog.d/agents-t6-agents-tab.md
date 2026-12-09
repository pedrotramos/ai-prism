### Added

- **Aba Agentes** (`#/agents`): uma lista só com os agentes que a pessoa pode usar, de qualquer origem. O selo de
  origem (Studio, A2A, Unity Gateway) é a única diferença entre eles. Filtros Todos, Meus, Compartilhados
  comigo, Unity Gateway e A2A, busca por nome ou descrição e um painel de detalhes com "Usar no chat", que abre
  um chat novo com o chip `@` do agente já no campo de mensagem. Unity Gateway e A2A mostram um estado vazio
  claro enquanto não houver agentes dessas origens; uma origem que não respondeu é dita, sem esconder as outras.
  Quando o administrador desliga os agentes, a aba diz isso. Textos em português, inglês e espanhol.
- "Criar agente" abre a entrada do Agent Studio (`#/agents/new`), que por ora avisa que o Studio ainda não está
  disponível nesta versão.

### Changed

- O item "Agentes" da barra lateral agora fica sempre visível e abre a nova aba. Os agentes agendados (W4-4)
  passam para `#/schedules`, com o item "Agentes agendados", que continua só aparecendo quando o recurso está
  ligado; a página em si não mudou.
