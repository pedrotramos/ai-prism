### Added

- **Agentes como ferramentas do chat**: o chat chama um agente do Studio por tool call ou por `@`. `@` no
  campo de mensagem lista os agentes que a pessoa pode executar e insere um chip (estado, não texto); o
  servidor oferece ao modelo, só naquele turno, a ferramenta de cada agente mencionado (até 8 por turno,
  mencionados primeiro). A mesma ferramenta é oferecida nos três caminhos do turno (chat, continuar e
  regenerar) e na execução sem supervisão.
- `GET /api/agent-catalog` (`?source=`, `?q=`) devolve os cartões dos agentes executáveis pelo chamador,
  escopados no app pelo dono e pelos compartilhamentos; `server/agents/sources.ts` é o encaixe das fontes
  (Studio agora; Unity e A2A plugam o mesmo adaptador).
- A chamada roda o agente com a identidade de quem chamou, o relógio monotônico e o tempo que resta do
  turno (`wallBudgetMs`); o resultado volta marcado como dado não confiável, limitado a 60.000 caracteres,
  e o uso é registrado como `studio_agent` só durante a chamada. Dentro de uma execução de agente o
  grupo `agents` nunca é oferecido (profundidade 1). Um pedido de aprovação dentro da chamada é recusado.
- Política da organização: o grupo `agents` (e `agents.studio`, `agents.a2a`, `agents.unity`) liga e
  desliga os agentes como ferramentas; novo cartão em Configurações → Administração → Ferramentas.
- `tool_choice`: com uma única menção, o turno força a ferramenta na primeira rodada se o modelo tem a flag
  `toolChoice` no catálogo; sem a flag, uma diretiva de sistema pede o uso da ferramenta.
- Seção **Agentes** no seletor de ferramentas (desligados por padrão) e textos em pt, en e es.

- Interruptor global `agents_catalog_enabled`: desligado, `GET /api/agent-catalog` responde `404 agents_disabled` e o registro de fontes não lista, não resolve e não executa agentes (inclusive referências antigas `agent:<key>` de um turno iniciado antes da troca), nos três caminhos do turno e na execução sem supervisão.
- O interruptor `agents_catalog_enabled` falha fechado: se a leitura da configuração falhar, o catálogo e as ferramentas de agente ficam desligados (mesma resposta `agents_disabled`), e os logs do código de agentes registram só um código de erro e ids, nunca o texto da exceção.
