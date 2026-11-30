### Fixed

- **Página Custos mais fiel.** O rodapé mostra a versão/commit do build em execução e a tag de custo da
  instalação; a parte de IA é rotulada como estimativa a preço de lista e o aviso de que o Lakebase sem tag
  fica de fora aparece quando é o caso. Cada instalação pode ter um valor de tag próprio
  (`AI_PRISM_COST_TAG`, padrão = nome do app) e o compute do Lakebase pode ser atribuído por id de instância
  (`AI_PRISM_LAKEBASE_INSTANCE_ID`). Teste de regressão: o custo de IA alocado por endpoint-dia nunca passa
  do custo do endpoint.
