### Corrigido

- **Custos de IA superestimados na página de Custos e no dashboard `ai-costs`**: o custo diário de um endpoint
  de Model Serving (que cobre todos os chamadores do workspace) era atribuído 100% ao app sempre que ele fazia
  ao menos uma chamada no dia, porque o denominador do rateio somava só os tokens do próprio app. Agora o
  denominador é o total de tokens do endpoint naquele dia, de qualquer chamador; o valor de IA é uma
  **estimativa** da fatia do app (por proporção de tokens). Textos (en, pt-BR, es) e docs atualizados.
