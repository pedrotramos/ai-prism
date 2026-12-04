### Fixed

- **Pedir um ajuste no chat não gera mais um segundo artefato.** `update_deck`, `update_spreadsheet` e `update_document` (e
  um bloco de texto que nomeia `"of": "<id>"`) agora gravam a **próxima versão do mesmo artefato**, com o mesmo id, em vez
  de uma cópia: a aba Artefatos mostra um item só. Vale igual em `/api/chat`, `/continue` e `/regenerate`. A versão
  anterior fica guardada em `artifact_versions`.
- **Uma edição que não pode ser aplicada é recusada, nunca copiada.** Se o artefato está sendo editado por outra edição
  (`busy`), se você só pode ver (`read_only`), se foi apagado (`gone`) ou é de outra conversa (`other_chat`), a ferramenta
  recusa antes de gastar qualquer coisa, um bloco escrito à mão no texto que nomeia esse artefato é descartado, e a
  resposta (HTTP 200) traz o evento `artifact_edit_refused` antes de `blocks` e um aviso em pt, en ou es, gravado na
  própria mensagem. Nada é criado, nenhuma versão é escrita e um rascunho não salvo não é selado. «Regenerar» é a nova
  tentativa. Quem era membro de um projeto e pedia ao chat para editar o artefato de outro membro recebia, em silêncio,
  uma cópia própria; agora recebe o aviso `read_only` e pode pedir a cópia de forma explícita.
- **Um bloco escrito pelo modelo não consegue se passar por artefato gerado pelo servidor.** Depois que uma edição é
  recusada, um bloco do mesmo tipo escrito à mão no texto é descartado; a exceção para o que uma ferramenta gerou deixou de
  depender de uma chave `staged` dentro do JSON (que o modelo podia escrever com escape unicode ou chave duplicada e assim
  criar um segundo artefato). O servidor agora guarda o texto exato dos blocos que ele mesmo injetou e só confia nesse
  registro; qualquer chave `staged` vinda do modelo é ignorada e removida, seja qual for a grafia.
- **A concessão não vence no meio de uma geração longa.** A renovação a cada 30 s só desiste quando a concessão foi
  de fato perdida; um erro passageiro do banco é tentado de novo no próximo ciclo. A escrita final do turno libera a
  concessão (o estúdio destrava assim que a versão é anunciada).
- **O cliente espera o tempo que o servidor mandou.** A nova tentativa automática após um `409 <tipo>_busy` respeita
  `retryAfterMs` entre 0,5 s e 120 s (o prazo da concessão), em vez de cortar em 30 s.

### Added

- **Cada gravação de artefato agora é versionada, com uma identidade só entre o chat e o estúdio.** O autosave continua
  alterando só o rascunho (sem versão nova); «Salvar» e «Aceitar» do ajuste por IA mandam `commit: true` e gravam a versão
  vN+1 (`studio_save` ou `studio_ai`). Um rascunho não salvo é selado como a própria versão (`draft_seal`) antes de uma
  edição do chat, e uma linha anterior ao versionamento (`version_no = 0`) vira `v1 legacy` + a versão nova na primeira
  escrita. Os eventos `artifact_phase` e `artifact_version` saem no fluxo do turno.
- **O turno segura uma concessão por (turno, artefato)** antes de gastar qualquer coisa, renova a cada 30 s e solta no
  `finally`; o ajuste por IA do estúdio (inclusive a prévia) segura a concessão durante a chamada inteira.
- **Cliente:** um `409 <tipo>_busy` ao salvar ou no autosave mantém as edições como estão, não entra em laço e tenta de
  novo uma vez depois de `retryAfterMs`. O evento `artifact_edit_refused { artifactKind, artifactId, reason, phase?, retryAfterMs? }`
  (nome estável) é novo no fluxo do turno.

### Changed

- **Salvar à mão com outra edição em andamento é recusado: `409 deck_busy` / `spreadsheet_busy` / `document_busy`**
  com `{ phase, retryAfterMs }` e sem conteúdo (antes sobrescrevia em silêncio e roubava a concessão). A prévia do ajuste
  por IA também segura a concessão agora, então uma segunda prévia ou um salvamento de outra aba esperam.
- **O banco recusa (`55006`) toda escrita de conteúdo sob concessão alheia, sem exceção** (migração 0038): a saída
  provisória da V1 (`app.lease_gate`, `markLegacyWrite`) foi removida. O titular continua passando por `app.artifact_claim`.

### Deploy notes

- Migração `0038_artifact_lease_gate_strict`: só DDL, idempotente (substitui a função `aipv_head_before`); o `down`
  restaura a saída da V1. Sem sonda de `ensureSchema` nesta branch.
