### Adicionado

- **Fontes do turno ligadas ao chat e salvas com a mensagem (C2, atrás de `CITATIONS`).** Cada resposta com dados agora
  registra as fontes que as ferramentas realmente usaram, derivadas só de dados estruturados: as tabelas lidas pelo SQL
  que o Genie executou (com o link "Abrir no Catalog Explorer" montado no servidor a partir do host do workspace), os
  documentos e páginas do Vector Search, os resultados da busca na web e a URL lida pelo `web_fetch`, a função do Unity
  Catalog e o nome da ferramenta MCP externa (nunca o texto do resultado). Python e geração de imagem nunca viram fonte.
  Os anexos da última mensagem entram igualmente em `/api/chat`, `/continue`, `/regenerate` e nas execuções de agente.
  O servidor atribui `S1`, `S2`… por turno e avisa o modelo por uma linha ao fim de cada resultado; a política de
  citação só entra no prompt em turnos com fonte possível (após a política de ferramentas), então conversa simples não
  gasta nenhum token a mais. Os marcadores `[[S1]]` viram `{{cite:n}}` ao fim do turno, ids desconhecidos são
  descartados e a lista numerada é gravada em `chat_messages.sources` (migração `0017_message_sources`, limite de 64 KB).
  O stream ganha o evento `source` e o evento `blocks` passa a ser enviado também quando só há fontes. O histórico
  reenviado ao modelo remove `{{cite:…}}` e mantém só o texto dos valores provisórios. `CITATIONS=off` desliga política,
  linha de fontes e resolução; fontes já gravadas continuam sendo devolvidas. Sem mudança visível até a interface (C4).
