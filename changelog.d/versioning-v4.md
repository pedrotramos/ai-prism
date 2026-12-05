### Added

- **Versões nos estúdios de deck, planilha e documento.** Um botão «Versões» abre a lista (v#, origem, autor, quando, «Revisão incompleta» e, no topo, «Rascunho não salvo»). Escolher uma versão
  a abre **somente leitura, no mesmo renderizador** do atual («Vendo v3 · Restaurar · Exportar · Voltar à versão atual»); o atual e a cópia de trabalho não são tocados até
  «Restaurar», que pergunta antes («O rascunho atual será salvo como versão antes.») e avisa «v3 restaurada como v8». «Salvar versão» só fica ativo com rascunho, um duplo clique
  cria uma versão só, e quando não havia nada a selar (`created: false`) não aparece aviso. O `.pptx` de uma versão de deck sai das operações de pintura **dos slides dessa versão**,
  extraídas da tela, e vai para a rota da própria versão; planilha e documento exportam pelo servidor.
- **Trava durante uma edição de IA.** Enquanto o chat ou a revisão visual segura o artefato, o estúdio mostra «Gerando…» ou «Revisando visualmente…» e desliga toda edição (título, notas,
  barra, inspetor, painel de IA, ações rápidas da seleção, menu de contexto, **atalhos de teclado** como desfazer, colar, duplicar e apagar, o editor e o «Salvar» do documento); **navegar pelos slides, a coluna de miniaturas e «Apresentar» continuam**. A trava vem dos eventos `artifact_phase` e
  `artifact_version` do turno (que destrava e recarrega o atual, com o aviso «v5 criada pelo chat») e de um `409 <tipo>_busy` numa gravação; neste caso o estúdio consulta
  `/state` a cada 2 s, recuando até 10 s e pausando com a aba oculta, e, se esta aba tinha uma edição que não gravou, ela é reenviada para que uma base velha caia no diálogo de conflito de sempre.
  Edições digitadas e ainda não salvas **não são apagadas** por um recarregamento ao destravar: a gravação delas encontra o diálogo de conflito se a base mudou.
- **Cartão do chat com a versão.** O cartão mostra «v4»; se o atual já passou dela, «v4» abre aquela versão só leitura e «Ver versão atual (v6)» abre o atual.
  Uma cópia antiga de um artefato legado mostra «Cópia antiga · abrir a atual», que abre o artefato que a substituiu; o cartão lê esse marcador (`supersededBy`) de `/state`, e enquanto o servidor não o enviar a ação não aparece.
  O cartão lê o estado do atual por um armazém ordenado: uma resposta de `/state` atrasada nunca sobrescreve um `artifact_version` mais novo, nem destrava uma trava mais nova.
- **Edição recusada, ao vivo.** O evento `artifact_edit_refused` mostra, sob a resposta, um aviso (ocupado com a fase, só leitura, não existe mais, outra conversa); quando o conteúdo
  gravado chega, o aviso ao vivo some e a mesma frase fica no texto, nunca duas vezes. Tudo em pt, en e es.

### Changed

- Os avisos de boa notícia dos estúdios («v5 salva») usam o aviso informativo do shell; `pushToast` dos estúdios continua sendo o de erro.
- As gravações de versão enviam `If-Match` com a revisão do mesmo armazém do autosave e adotam a revisão da resposta, então o próximo autosave depois de restaurar ou salvar não conflita consigo mesmo.
  Um `428` (cliente sem base) é registrado e nunca repetido; um `409` de conflito abre o diálogo de conflito existente.
