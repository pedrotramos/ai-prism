### Added

- **Tabelas e motor dos agendamentos de usuário (migração 0041, `schedules`, `schedule_contents`, `schedule_runs`).** O motor
  de agentes (ADR-0018: o mesmo timer, a mesma transação de claim, o mesmo lock e o mesmo `globalCap` de 4) agora também
  reivindica agendamentos dentro do envelope do admin. O nome, o prompt e o idioma ficam em `schedule_contents`, com
  política só do dono: o admin lê os metadados (frequência, estado, custo) e pausa, mas nunca vê o que o usuário pediu.
  Triggers de guarda no banco impedem que o dono levante uma pausa do admin e que o scheduler escreva além da contabilidade
  da execução. Um agendamento sem dados da empresa roda no horário como o app, num chat novo do dono, com os eventos
  gravados pelo runner de turnos. As ferramentas da execução são o snapshot ∩ o que o dono tem habilitado ∩ a política do
  admin (uma ferramenta que saiu é descartada e anotada, não derruba o agendamento). Há um jitter determinístico de 0 a 90 s
  por agendamento.
- **Um agendamento com ferramentas de dados da empresa nunca roda sozinho como o app.** O slot vira UMA execução
  `awaiting_user` (a anterior vira `skipped/not_opened`), com `fallback_reason` e sem chamada ao gateway nem linha em
  `turn_runs`. Uma segunda barreira em `invokeTool` recusa (`sp_no_company_data`) qualquer ferramenta de dados antes de
  qualquer chamada de rede. O modo offline é opcional e não vem nesta versão: o guard recusa `user_offline` sempre.

### Changed

- **O scheduler não acorda mais o banco à toa (D52).** Guarda na memória a próxima hora devida (agentes e agendamentos),
  arma um timer para ela e só consulta o Lakebase quando algo vence, quando esta réplica altera um agendamento, na
  inicialização e num refresh preguiçoso que uma requisição autenticada dispara (no máximo a cada 5 min), que é como uma réplica descobre agendamentos criados em outra. Sem requisições, um
  app ocioso faz 0 consultas. Nunca há uma conexão LISTEN aberta.
