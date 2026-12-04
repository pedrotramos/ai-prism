### Fixed

- **Pedir um ajuste no chat não gera mais um segundo artefato.** `update_deck`, `update_spreadsheet` e `update_document` (e
  um bloco de texto que nomeia `"of": "<id>"`) agora gravam a **próxima versão do mesmo artefato**, com o mesmo id, em vez
  de uma cópia: a aba Artefatos mostra um item só. Vale igual em `/api/chat`, `/continue` e `/regenerate`. A versão
  anterior fica guardada em `artifact_versions`. Se o artefato não puder ser revisado (é de outra pessoa, de outra
  conversa, foi apagado ou está sendo editado por outra edição), o bloco vira um artefato novo, como antes: o que o modelo
  escreveu nunca se perde e uma edição nunca sobrescreve outra.

### Added

- **Cada gravação de artefato agora é versionada, com uma identidade só entre o chat e o estúdio.** O autosave continua
  alterando só o rascunho (sem versão nova); «Salvar» e «Aceitar» do ajuste por IA mandam `commit: true` e gravam a versão
  vN+1 (`studio_save` ou `studio_ai`). Um rascunho não salvo é selado como a própria versão (`draft_seal`) antes de uma
  edição do chat, e uma linha anterior ao versionamento (`version_no = 0`) vira `v1 legacy` + a versão nova na primeira
  escrita. Os eventos `artifact_phase` e `artifact_version` saem no fluxo do turno.
- **O turno segura uma concessão por (turno, artefato)** antes de gastar qualquer coisa, renova a cada 30 s e solta no
  `finally`; o ajuste por IA do estúdio (inclusive a prévia) segura a concessão durante a chamada inteira.
- **Cliente:** um `409 <tipo>_busy` ao salvar ou no autosave mantém as edições como estão, não entra em laço e tenta de
  novo uma vez depois de `retryAfterMs`.

### Changed

- **Salvar à mão com outra edição em andamento é recusado: `409 deck_busy` / `spreadsheet_busy` / `document_busy`**
  com `{ phase, retryAfterMs }` e sem conteúdo (antes sobrescrevia em silêncio e roubava a concessão). A prévia do ajuste
  por IA também segura a concessão agora, então uma segunda prévia ou um salvamento de outra aba esperam.
- **O banco recusa (`55006`) toda escrita de conteúdo sob concessão alheia, sem exceção** (migração 0038): a saída
  provisória da V1 (`app.lease_gate`, `markLegacyWrite`) foi removida. O titular continua passando por `app.artifact_claim`.

### Deploy notes

- Migração `0038_artifact_lease_gate_strict`: só DDL, idempotente (substitui a função `aipv_head_before`); o `down`
  restaura a saída da V1. Sem sonda de `ensureSchema` nesta branch.
