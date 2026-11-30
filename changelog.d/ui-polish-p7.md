### Fixed

- **Página Custos mais fiel.** O rodapé mostra a versão/commit do build em execução e a tag de custo da
  instalação; a parte de IA é rotulada como estimativa a preço de lista e o aviso de que o Lakebase sem tag
  fica de fora aparece quando é o caso. Cada instalação pode ter um valor de tag próprio
  (`AI_PRISM_COST_TAG`, padrão = nome do app) e o Lakebase Autoscaling é atribuído pelos UIDs do projeto e da branch do próprio app
  (`AI_PRISM_LAKEBASE_PROJECT_ID` / `AI_PRISM_LAKEBASE_BRANCH_ID`, ou resolvidos em runtime pela API do
  Lakebase; sem a branch o Lakebase não é contado, nunca o projeto inteiro; Provisioned: `AI_PRISM_LAKEBASE_INSTANCE_ID`). A cobrança, que é da conta
  inteira, agora é restrita ao workspace do app. O aviso de Lakebase sem tag só some quando ele é identificado. Teste de regressão: o custo de IA alocado por endpoint-dia nunca passa
  do custo do endpoint.
  Sem `DATABRICKS_WORKSPACE_ID` válido a infraestrutura não é consultada (falha fechada) e a página avisa.
