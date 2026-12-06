### Added

- **Os turnos do chat continuam rodando quando a aba é recarregada ou fechada, e a resposta é salva.** Os três
  caminhos (`/api/chat`, continuar e regenerar) agora rodam num `TurnRunner` no servidor, separado da requisição
  HTTP: fechar a aba só desanexa o cliente, nunca cancela a chamada ao modelo. Cada evento recebe um número
  (`id:` do SSE; o primeiro quadro é `run`), é gravado em lotes (a cada 250 ms) e pode ser retomado com
  `GET /api/turns/:id/events` (`Last-Event-ID` ou `?after=`); `GET /api/sessions/:id/turn` diz se há um turno
  ativo. **Parar** (`POST /api/turns/:id/cancel`) mantém o texto parcial com um aviso; o teto de 10 minutos
  (`TURN_MAX_MS`) e o desligamento do servidor fazem o mesmo. Um turno por chat em todas as instâncias (409
  `turn_in_flight`, código `turn_busy`) e no máximo `TURN_MAX_ACTIVE_PER_USER` (3) por usuário (429
  `turn_limit`). `TURN_RUNNER=0` restaura o comportamento anterior, sem mudança de esquema. O `id:` de cada evento vai no mesmo bloco do `data:` (um `EventSource` nativo vê `lastEventId` e reenvia `Last-Event-ID`); o limite por usuário é contado e inserido de forma atômica; se o armazenamento da execução estiver indisponível o turno é recusado com 503 `turn_storage_unavailable` (nunca roda sem rastreio); um 401 do gateway num turno do usuário é registrado como `token_expired`.

### Changed

- **A manutenção por hora não tem mais timer: o banco pode suspender.** As varreduras de retenção, de chats
  temporários, de compartilhamentos e a nova de turnos agora começam na primeira requisição autenticada depois de
  uma hora, em segundo plano e nunca no caminho da requisição; sem requisições, nenhuma consulta ao banco. Um carimbo
  gravado (`maintenance_last_sweep_at`) e um advisory lock fazem N instâncias iniciarem uma só rodada. Um
  compartilhamento expirado já é ilegível na leitura, então a limpeza tardia é segura. A migração 0040 dá à
  identidade de manutenção as políticas da varredura de turnos. Docs de operações atualizados em EN, pt-BR e es.

### Fixed

- **Um turno que o servidor perdeu no meio não fica "em andamento" para sempre.** Uma execução cuja concessão
  (lease) expirou vira `interrupted` na próxima vez que alguém olha o chat (ou na rodada de manutenção), os
  eventos de uma execução terminada somem após 1 h e as execuções após 30 dias.
