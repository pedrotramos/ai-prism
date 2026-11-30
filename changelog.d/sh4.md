### Fixed

- **Planilhas e documentos deixam de se sobrescrever em silêncio.** Duas abas (ou, com o compartilhamento da
  2.0.0, o dono e um editor) que salvavam a mesma planilha ou o mesmo documento faziam a última gravação
  vencer sem aviso, e duas edições com IA gastavam o orçamento do modelo ao mesmo tempo. Agora o salvamento
  e a edição com IA dizem em qual revisão se basearam; uma base antiga responde 409 `spreadsheet_conflict` /
  `document_conflict` com a versão atual, e uma segunda edição com IA simultânea responde 409
  `spreadsheet_busy` / `document_busy` antes de qualquer chamada ao modelo (a reserva dura 120 s, como nos
  decks). Os estúdios mostram o diálogo "foi alterado em outro lugar" (recarregar a versão salva; "manter a minha e
  sobrescrever" só aparece para uma edição manual salva, nunca para uma prévia de IA feita sobre a versão antiga)
  e o aviso de edição em andamento, em pt-BR, en e es. Abas abertas antes do deploy
  continuam salvando (sem revisão base, só com um aviso no log).
- **Quem editou por último fica registrado.** Decks, planilhas e documentos guardam `updated_by` (o e-mail de
  quem gravou) a cada escrita. Migração `0021_artifact_concurrency` (só DDL, com down): colunas `revision`,
  `tweak_claim` e `tweak_claim_until` em planilhas e documentos, e `updated_by` nas três tabelas. Para
  reverter, desfaça primeiro as migrações que dependem delas (o down apaga o histórico de revisões).
- **Fechar o diálogo de conflito devolve o foco ao lugar certo.** Ao aceitar uma prévia de IA, o botão
  "Aceitar e salvar" fica desabilitado durante o salvamento, então o foco caía no `<body>` antes de o diálogo
  "foi alterado em outro lugar" (ou "edição em andamento") abrir, e nenhuma forma de fechá-lo (Esc, botões,
  clique fora) o devolvia a um controle utilizável. Agora todos os caminhos de saída devolvem o foco ao
  "Aceitar e salvar" enquanto ele existe e, depois de recarregar a versão salva, ao painel de IA do estúdio.
