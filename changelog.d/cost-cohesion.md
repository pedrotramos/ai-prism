### Fixed

- **Custos coerentes entre rodapé da resposta, barra lateral e `/cost`**: o rodapé de cada resposta reprecificava os
  tokens brutos a preço de lista (sem o desconto de cache), então a soma das conversas passava do total da barra
  lateral. Agora o rodapé mostra o valor que o ledger gravou (`chat_messages.cost_usd`, migração 0032); o diálogo
  `/cost` separa **Respostas** e **Overhead** (títulos, roteador, embeddings, busca na web…) e lista todo tipo de
  chamada. A aba Custos passa a se chamar "Faturado (system tables, com atraso)", com tooltip sobre o atraso.
  Nova página `docs/cost-reconciliation.md` (en, pt-BR, es).
