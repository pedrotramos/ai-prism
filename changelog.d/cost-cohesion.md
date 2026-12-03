### Fixed

- **Custos coerentes entre rodapé da resposta, barra lateral e `/cost`**: o rodapé de cada resposta reprecificava os
  tokens brutos a preço de lista (sem o desconto de cache), então a soma das conversas passava do total da barra
  lateral. Agora o rodapé mostra o valor que o ledger gravou (`chat_messages.cost_usd`, migração 0032); o diálogo
  `/cost` separa **Respostas** e **Overhead** (títulos, roteador, embeddings, busca na web…) e lista todo tipo de
  chamada. A aba Custos passa a se chamar "Faturado (system tables, com atraso)", com tooltip sobre o atraso.
  Nova página `docs/cost-reconciliation.md` (en, pt-BR, es).
- **`/cost` mostra "Este mês" e "Total do chat"**: o gasto da conversa dentro da mesma janela e fuso da barra lateral, e o
  gasto de toda a vida da conversa, rotulados. A soma das conversas "Este mês" mais o gasto sem conversa fecha com a barra
  lateral, ao centavo, inclusive na virada do mês. O rodapé de cada resposta continua sendo o custo daquela resposta.
