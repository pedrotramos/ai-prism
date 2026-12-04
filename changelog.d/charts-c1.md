### Changed

- **O servidor escolhe a melhor forma de cada gráfico**: `shared/chartForm.ts` roda em todo bloco `chart` (modo 1, candidato, e modo 2, série em linha) e aplica as regras 1-8: categorias viram barras do maior para o menor (deitadas com mais de 8 categorias ou rótulos longos), tempo com 3 pontos ou mais vira linha cronológica, faixas e escalas com ordem natural mantêm a ordem, pizza só quando o usuário pede (2 a 6 partes positivas) e um valor único vira tabela. Um pedido explícito do usuário ("em pizza", "gráfico de linha") vence quando os dados cabem na forma, e é lido do texto do próprio usuário nas três rotas do turno (chat, continuar, regenerar). O caso da imagem 1 (seis times desenhados como linha) agora sai como barras ordenadas.
- **Um gráfico por conjunto de dados**: um segundo bloco de gráfico com os mesmos dados (em outra forma, ou o mesmo `candidate_N` duas vezes) é descartado e contado (`chart_duplicate_dropped` no log). Os candidatos de uma planilha ou do Genie One saem com uma forma por (dimensão, medida): sem gêmeo de pizza, e pivô e mapa de calor da mesma matriz viram um único candidato `heatmap`. `scripts/fixtures/analysis-candidates.golden.json` foi regenerado (23 → 15 candidatos: 6 pizzas e 2 pivôs a menos, o restante idêntico).
- **Instruções ao modelo**: a política de gráficos, o outline de decks e a descrição da skill de sistema `chart-generation` (pt, en, es) trazem as mesmas regras de forma e "um único gráfico por conjunto de dados".

### Deploy notes

- Nova variável `CHART_FORM` (padrão `on`): `shadow` só registra a decisão (`chart_form` no log) sem alterar o bloco; `off` devolve a forma do modelo. A remoção de duplicatas fica ligada nos três modos.
