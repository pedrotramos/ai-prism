### Added

- **Base de armazenamento dos turnos destacados (migração 0039).** As tabelas `turn_runs` (uma execução por
  turno, no máximo uma `running` por conversa, com lease por instância e pedido de cancelamento) e
  `turn_events` (os eventos do turno em lotes, para reconectar depois de recarregar a aba) e o módulo
  `server/db/turnRuns.ts` (`createTurnRun`, `appendTurnEvents`, `finishTurnRun`, `requestCancel`,
  `activeTurnForSession`, `readTurnEvents`, `recoverExpired`). Ainda não há rota nem executor: nada muda para
  quem usa o app. Cada consulta é restrita ao dono (RLS com FORCE, duas políticas `aitr_*` na forma InitPlan,
  sem leitura de administrador) e o token do usuário nunca é gravado.

### Deploy notes

- A migração 0039 só cria estrutura (DDL, idempotente); o rollback (`0039_turn_runs.down.sql`) remove as duas
  tabelas sem afetar conversas, porque os eventos são transitórios.
