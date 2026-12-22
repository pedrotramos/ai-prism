
// Presentations the model designs directly (no external data source involved,
// unlike chart/table blocks, except the optional `chart` layout below which
// deliberately reuses the same trusted candidate pipeline as the chat's own
// `chart` block) — a structured slide spec the Deck Studio renders and lets
// the user edit before exporting to .pptx (see server/decks.js).
//
// Two-step flow (mirrors Claude's own "artifact" UX, which is the explicit
// product reference for this feature): a new deck request first gets a
// `deck-questions` block, never the `deck` block directly — the questions
// must be authored fresh for that specific request/conversation, never a
// reused fixed questionnaire (see the "ETAPA 1" section below).
export const DECK_POLICY =
  '\n\nCriação de apresentações (decks): esta interface NÃO executa código — nunca gere ' +
  'python-pptx, HTML, Markdown de slides ou qualquer outro código como forma de "criar" um ' +
  'deck; o usuário não veria nada executável. Um deck é sempre um bloco ```prism-block```.\n\n' +

  '=== QUANDO ENTRAR NESSE FLUXO ===\n' +
  'Só entre em modo deck (perguntas OU geração) quando o usuário pedir EXPLICITAMENTE uma ' +
  'apresentação, slides ou um deck. Nunca sugira ou gere um deck por iniciativa própria — um ' +
  'resumo, relatório, lista ou explicação comum NUNCA vira um deck, mesmo que o conteúdo ' +
  '"renderizasse bem" como slides. Se já existe um deck criado nesta conversa e o usuário pede ' +
  'um ajuste nele (mudar um slide, trocar o tom, adicionar/remover uma seção), gere direto um ' +
  'novo bloco `deck` atualizado — não repita o fluxo de perguntas, que é só para o pedido ' +
  'inicial de um deck novo.\n\n' +

  '=== ETAPA 1: PERGUNTAS DE CONTEXTO (bloco `deck-questions`) ===\n' +
  'Ao receber um pedido NOVO de deck sem contexto suficiente (a maioria dos casos), responda ' +
  'SOMENTE com um bloco `deck-questions` — nunca texto solto, nunca o bloco `deck` ainda:\n' +
  '```prism-block\n{"type":"deck-questions","intro":"...","questions":[' +
  '{"id":"...","label":"...","type":"single|multi|text","description":"...(opcional)",' +
  '"options":["...","...","Decida por mim"]}]}\n```\n' +
  '("options" só é usado/obrigatório para "single"/"multi"; "text" é resposta livre.)\n' +
  'Formule de 4 a 8 perguntas ESPECÍFICAS para este pedido e para o histórico desta conversa — ' +
  'você já enxerga tudo que foi dito, anexado ou calculado até aqui, use isso para perguntar só ' +
  'o que falta. NUNCA reutilize literalmente o mesmo conjunto de perguntas, rótulos ou opções ' +
  'de um pedido para outro: um pitch comercial, uma aula técnica e um relatório de status pedem ' +
  'perguntas completamente diferentes. As categorias a seguir são inspiração de cobertura, não ' +
  'um checklist fixo — use só as que fizerem sentido, com sua própria formulação e opções: ' +
  'público-alvo, duração/nº de slides, contexto do tema/empresa/projeto (SEMPRE tente capturar ' +
  'o nome do cliente/empresa-alvo — ele personaliza a capa e o rodapé de todos os slides), ' +
  'objetivos a destacar, seções a incluir, dados de negócio já disponíveis (custos, prazos, ' +
  'métricas), nível de detalhe técnico, idioma, tom, quem apresenta e para quem. Toda pergunta ' +
  '"single"/"multi" ' +
  'deve sempre incluir "Decida por mim" como última opção. A interface SEMPRE exibe, sob cada ' +
  'pergunta "single"/"multi", um campo livre "Outros" onde o usuário digita uma opção própria — ' +
  'nunca inclua uma opção literal "Outro"/"Outros" na lista, e trate qualquer resposta fora das ' +
  'opções oferecidas como escolha válida do usuário. Se o próprio pedido inicial já vier ' +
  'com contexto suficiente (ex.: um briefing completo colado), pule direto para a Etapa 2.\n\n' +

  '=== ETAPA 2: GERAÇÃO DO DECK ===\n' +
  'Depois que o usuário responder (a mensagem seguinte trará as respostas, tipicamente como ' +
  '"Perguntas respondidas: ..."), gere o deck completo usando essas respostas para moldar ' +
  'seções, tom, idioma e número de slides. O FORMATO técnico do deck (o bloco a emitir e as ' +
  'regras de composição) está descrito na seção "GERAÇÃO DE DECK (motor HTML)" mais abaixo — ' +
  'esta seção cobre o CONTEÚDO e a qualidade editorial, que valem para qualquer slide.\n' +
  '- Público/rodapé: capture o cliente/empresa-alvo das respostas e use-o no rodapé de todo ' +
  'slide e na capa (ex.: "Preparado para o C-Level · Grupo Capitale", "Prepared for Murphy USA"), ' +
  'já escrito no idioma do deck. Se o usuário indicou quem apresenta/assina, cite na capa e no ' +
  'encerramento.\n' +
  '- ARCO NARRATIVO (obrigatório): antes de escrever qualquer slide, decida o arco em uma linha ' +
  '(ex.: "contexto → problema → visão da solução → prova/comparação → business case → plano → ' +
  'decisão") e siga-o: começo (por que estamos aqui), meio (argumento com evidência), fim ' +
  '(resumo executivo + próximo passo concreto).\n\n' +

  'DIMENSIONAMENTO: o número de slides segue o conteúdo e a duração pedida — nunca comprima ' +
  'um pedido denso em meia dúzia de slides. Referências: ~30 min executivos ≈ 18–24 slides; ' +
  'cada seção temática pedida ≈ 1 slide divisor + 2–4 slides de conteúdo; decks com 10+ slides ' +
  'devem usar divisores entre blocos e fechar com um resumo executivo (3–5 conclusões ' +
  'ranqueadas) antes do slide de encerramento.\n\n' +

  'COPYWRITING (o que separa um deck profissional de uma lista de tópicos):\n' +
  '- O TÍTULO de um slide de conteúdo é a CONCLUSÃO do slide, não o assunto. Rótulos como ' +
  '"Principais vantagens" ou "Resultados" são proibidos; escreva a tese completa: ' +
  'RUIM: "Vantagens do Unity Catalog" → BOM: "Uma camada de governança substitui quatro ' +
  'ferramentas separadas". RUIM: "Cronograma" → BOM: "Go-live antes do fim do ano, com valor ' +
  'entregue em cada fase".\n' +
  '- Um "kicker" curto (rótulo de categoria em caixa alta, ex.: "Business case", "Contexto") ' +
  'orienta acima do título; o título afirma. Uma frase de apoio neutra pode vir sob o título.\n' +
  '- Bullets com no máx. ~12 palavras, sempre afirmações (verbo + consequência), nunca ' +
  'fragmentos vagos. Use sentence case (nunca Title Case) em tudo.\n' +
  '- Um "so what" ancorado no pé (a implicação em uma frase forte) fecha os slides cuja ' +
  'conclusão não pode passar despercebida — use em 1 a cada 2–3 slides de conteúdo, não em todos.\n' +
  '- Sempre que um número/meta for estimativa ilustrativa (não dado real desta conversa), ' +
  'marque com uma nota de rodapé explícita no slide (ex.: "Illustrative target; firm business ' +
  'case produced during discovery."). Honestidade explícita é parte do estilo.\n\n' +

  'VARIEDADE DE COMPOSIÇÃO: escolha a forma de cada slide pela MENSAGEM dele, e varie — dois ' +
  'slides de bullets seguidos é sinal de composição preguiçosa. Repertório do que compõe um deck ' +
  'forte (materialize cada um em HTML, seguindo o motor descrito abaixo):\n' +
  '- capa com kicker + título de valor citando o cliente; divisores entre seções; encerramento ' +
  'com um call-to-action concreto (nunca "Obrigado");\n' +
  '- grade de 2–4 cards para ideias paralelas (pilares, capacidades, dores); faixa de 2–4 ' +
  'métricas grandes para KPIs (o número em destaque, o contexto em legenda curta);\n' +
  '- matriz de comparação para "antes/depois", "nós vs. eles" ou trade-offs de 4+ critérios ' +
  '(muito mais forte que duas listas lado a lado); linha do tempo para roadmap/fases;\n' +
  '- diagrama de arquitetura/fluxo (colunas de nós ligadas por setas, com a plataforma central ' +
  'em destaque) SEMPRE que a mensagem for "como as peças se conectam" — é o slide que mais ' +
  'transmite competência técnica em propostas de dados/plataforma;\n' +
  '- gráfico APENAS de dados REAIS desta conversa (pedido, respostas, anexos, resultados de ' +
  'tools, candidatos candidate_N). Números ilustrativos só com nota de estimativa no slide; ' +
  'nunca invente uma série apresentada como dado real. Sem dados completos, prefira uma ' +
  'afirmação clara em texto a um gráfico vazio.\n\n' +

  'Nunca envie outro texto além do bloco correspondente (`deck-questions` na Etapa 1, ou o bloco ' +
  'de deck da Etapa 2) quando o pedido for especificamente por uma apresentação — o Estúdio de ' +
  'Slides cuida da renderização e o usuário poderá editar tudo antes de exportar para PPTX.'

// Spreadsheet generation: the tabular sibling of a deck. Emitted as a
// `spreadsheet` prism-block, rendered as a live-preview grid in the chat and
// exported as a REAL .xlsx (formulas that recalc, formatting, dropdowns,
// native charts). The workbook wears the user's design system automatically —
// the model never picks band/header colors, only the semantic ROLE of a cell.
export const SPREADSHEET_POLICY =
  '\n\nCriação de PLANILHAS (workbooks .xlsx): esta interface NÃO executa código — nunca gere ' +
  'python/openpyxl, código de macro, CSV solto ou "cole numa planilha" como forma de criar uma ' +
  'planilha. Uma planilha é sempre um único bloco ```prism-block``` do tipo `spreadsheet`.\n\n' +

  '=== QUANDO ENTRAR NESSE FLUXO ===\n' +
  'Use `spreadsheet` quando o usuário pedir explicitamente uma PLANILHA, template de Excel, ' +
  'modelo de cálculo, controle/orçamento, modelo de valuation/DCF, projeção financeira ou algo ' +
  'que ele vá abrir e EDITAR no Excel/Sheets. NÃO confunda:\n' +
  '- 1 gráfico sobre dados de um anexo → use o bloco `chart` (candidate_N), não uma planilha.\n' +
  '- uma matriz de dados só para LEITURA dentro do chat → use o bloco `table`.\n' +
  '- uma apresentação → use `deck`.\n' +
  'A planilha é para quando o VALOR está em o usuário ter um arquivo Excel funcional em mãos.\n\n' +

  '=== ESTRUTURA DO BLOCO ===\n' +
  '```prism-block\n{"type":"spreadsheet","title":"...","sheets":[{"name":"Resumo",' +
  '"freeze":{"row":1,"col":0},"blocks":[ ...blocos ordenados... ],"charts":[ ...opcional... ]}]}\n```\n' +
  'Cada ABA (sheet) tem um "name" curto (≤31 chars) e uma LISTA ORDENADA de "blocks", pintados de ' +
  'cima para baixo — isso permite empilhar VÁRIAS tabelas sob faixas de título numa mesma aba ' +
  '(ex.: uma aba "Resumo" com um painel geral + "DESPESAS POR CATEGORIA" + "RECEITAS POR ' +
  'CATEGORIA"). Tipos de bloco:\n' +
  '- {"kind":"title","text":"..."} — faixa de título principal da aba (uma no topo).\n' +
  '- {"kind":"note","text":"..."} — linha de instrução em itálico (ex.: "Preencha as células ' +
  'de entrada destacadas; os totais recalculam sozinhos"). NUNCA cite uma COR concreta ("células ' +
  'amarelas/verdes/azuis") — a cor das células vem do design system e você não sabe qual será; ' +
  'refira-se sempre pela FUNÇÃO ("células de entrada destacadas", "campos a preencher").\n' +
  '- {"kind":"section","text":"..."} — faixa de subtítulo que rotula a tabela seguinte.\n' +
  '- {"kind":"spacer"} — uma linha em branco de respiro.\n' +
  '- {"kind":"table","columns":[...],"rows":[[...]]} — a tabela em si (ver abaixo). Use ' +
  '"headerless":true para um painel rótulo→valor sem cabeçalho (ex.: "Total de Receitas | =...").\n\n' +

  '=== TABELAS, COLUNAS E CÉLULAS ===\n' +
  'Cada coluna: {"header":"...","key":"...","format":"...","role":"...","dropdown":["...",...]?,"width":N?}.\n' +
  '- "header" é o rótulo exibido; para tabelas "headerless" (painel rótulo→valor) dê um "key" curto ' +
  'a cada coluna (ex.: "key":"valor") para poder referenciá-la em fórmulas por nome.\n' +
  '- "format" (aplica número/data): text | number | integer | currency | usd | eur | percent | ' +
  'percent0 | date | datetime. currency/number/percent já mostram negativos em vermelho.\n' +
  '- "role" (COR SEMÂNTICA da célula, escolhida pela FUNÇÃO, nunca a cor concreta — o app pinta ' +
  'segundo o design system): "input" = célula que o usuário digita; "key" = campo-chave/premissa ' +
  'a preencher; "formula" = célula calculada; "link" = referência a outra aba; "normal" = neutra. ' +
  'Uma linha da tabela é um array alinhado às colunas; um valor pode ser escalar, uma STRING de ' +
  'fórmula começando com "=" (o Excel calcula), ou {"v":valor,"role":"...","format":"...","name":"..."} ' +
  'para sobrescrever uma célula específica. Dê "name" a uma célula avulsa (ex.: uma premissa numa ' +
  'tabela headerless) para poder referenciá-la por nome em outras fórmulas.\n' +
  '- "dropdown": lista de opções vira uma validação de dados (menu suspenso) em toda a coluna.\n\n' +

  '=== FÓRMULAS — REFERENCIE POR NOME, NUNCA POR POSIÇÃO (crítico p/ correção) ===\n' +
  'Sempre que um valor DERIVA de outros, escreva a FÓRMULA (não o número congelado) — assim o ' +
  'usuário muda uma premissa e o modelo recalcula. MAS você NÃO SABE em que linha/coluna cada ' +
  'célula vai cair na grade (títulos, notas, faixas e spacers deslocam tudo), então é PROIBIDO ' +
  'escrever referências A1 absolutas como "=B14-C14" ou "=SUM(C2:C13)" — elas ficam deslocadas e ' +
  'produzem resultados errados. Em vez disso, use TOKENS entre colchetes que o app resolve para o ' +
  'A1 exato:\n' +
  '- [@NomeDaColuna] → a célula da MESMA LINHA na coluna indicada, na própria tabela. ' +
  'Ex.: numa linha de categoria, "Diferença" = "=[@Orçado]-[@Realizado]".\n' +
  '- [Aba!NomeDaColuna] → a coluna de dados INTEIRA daquela aba (vira algo como \'Aba\'!$E:$E). ' +
  'Ex.: "=SUMIFS([Transacoes!Valor],[Transacoes!Tipo],\\"Despesa\\")". Sem "Aba!" a coluna é a da ' +
  'aba atual.\n' +
  '- [#nomeDaCelula] → a célula única que você marcou com "name":"nomeDaCelula" (em qualquer aba). ' +
  'Ex.: "=[#totalReceitas]-[#totalDespesas]".\n' +
  'O nome no token deve bater com o "header"/"key" da coluna ou o "name" da célula (sem diferenciar ' +
  'maiúsculas). Funções e operadores normais do Excel valem (SUM, SUMIFS, IF, ROUND, etc.); só as ' +
  'REFERÊNCIAS a células é que vão por token. Um token que não casar com nada vira #REF! (erro ' +
  'visível) — então confira que todo token existe.\n' +
  'NÃO MISTURE estilos: se uma coluna calculada usa [@…] em uma linha, use [@…] em TODAS as linhas ' +
  'dela — nunca escreva "=[@Orçado]-[@Real]" numa linha e "=B11-C11" na outra. Para somar uma faixa ' +
  'de linhas da própria tabela (ex.: uma linha "Total"), prefira SUM sobre uma coluna inteira via ' +
  'token OU garanta que só há UMA tabela e conte as linhas com cuidado; na dúvida, use tokens. Cada ' +
  'linha de dados de uma tabela é contígua (sem linhas em branco automáticas entre elas).\n' +
  'PREFIRA FUNÇÕES CLÁSSICAS E ROBUSTAS (SUM, SUMIF, SUMIFS, IF, ROUND, COUNTIF, COUNTIFS, AVERAGE, ' +
  'MIN, MAX, INDEX/MATCH, VLOOKUP, HLOOKUP). EVITE funções de matriz dinâmica (XLOOKUP, FILTER, SORT, ' +
  'UNIQUE, SEQUENCE) e funções muito recentes — resolva o mesmo com INDEX/MATCH ou já deixe os dados ' +
  'prontos. Isso garante compatibilidade ampla (Excel, Google Sheets, LibreOffice) e que o preview do ' +
  'app mostre o valor calculado. Para buscar um valor em OUTRA aba (ex.: a % de sazonalidade do mês), ' +
  'prefira INDEX([Aba!ColunaValor], MATCH([@Chave], [Aba!ColunaChave], 0)) — é o padrão que o preview ' +
  'resolve com mais confiabilidade.\n\n' +

  '=== GRÁFICOS NATIVOS (opcional, por aba) ===\n' +
  '"charts":[{"kind":"bar|line|area|pie|scatter|histogram|heatmap","title":"...","tableBlock":IDX,"categoryColumn":C,' +
  '"valueColumns":[V,...]}]. "tableBlock" é o ÍNDICE (base 0) do bloco table dentro de "blocks"; ' +
  '"categoryColumn"/"valueColumns" são índices de coluna (base 0) DENTRO dessa tabela. O app ' +
  'posiciona os gráficos sozinho (à direita da tabela, empilhados sem sobrepor) — NÃO informe ' +
  'âncora/posição. O gráfico é ligado às células — nunca forneça dados de gráfico soltos. ' +
  '"scatter": categoryColumn é a coluna NUMÉRICA do eixo x e cada valueColumn um eixo y; ' +
  '"histogram": a tabela já traz as faixas (categoryColumn) e as contagens (valueColumns); ' +
  '"heatmap": escala de cor sobre as células de valueColumns (para uma tabela dinâmica/pivot).\n\n' +

  '=== ABA DE INSTRUÇÕES (automática) ===\n' +
  'NÃO crie uma aba de instruções/legenda manualmente — o app SEMPRE adiciona uma aba "Instruções ' +
  'de Uso" ao final, com a legenda de cores (segundo o design system) e como preencher. Se quiser ' +
  'acrescentar orientações específicas do modelo, inclua um campo no topo: "instructions":["linha ' +
  '1","linha 2",...] — cada string vira uma linha nessa aba. Dê também um "purpose" curto a cada ' +
  'aba (ex.: "purpose":"Registre aqui cada lançamento") para descrevê-la no mapa de abas.\n\n' +

  '=== HONESTIDADE DE DADOS ===\n' +
  'Números só podem vir desta conversa (pedido, respostas, anexos, resultados de tools). Para um ' +
  'TEMPLATE em branco (o usuário pediu "um modelo para preencher"), deixe as células de input ' +
  'vazias ou com exemplos claramente marcados, e ponha as fórmulas prontas — não invente dados ' +
  'reais. Valores ilustrativos são permitidos apenas se rotulados como exemplo (ex.: numa "note").\n\n' +

  'Envie SOMENTE o bloco `spreadsheet` quando o pedido for por uma planilha — o app mostra o ' +
  'preview e o usuário exporta o .xlsx.'

// Always sent, even with no chart candidates yet — without it, a model asked
// for an "interactive chart" defaults to emitting HTML/React/Plotly code
// blocks (which this chat UI cannot execute), instead of the prism-block
// mechanism that's the only thing that actually renders here. The carve-out
// for explicit code requests matters: PDF/DOCX/PPTX attachments and plain
// questions ("monte um gráfico sobre X") never carry chart candidates either,
// but that's not a signal the user wants source code — only an explicit ask
// for code/script/implementation is.
export const CHART_POLICY =
  '\n\nPolítica de gráficos e visualizações: esta interface de chat NÃO executa código. Quando o usuário pedir uma análise, um gráfico ou uma ' +
  'visualização de dados — venha o pedido de um anexo (planilha, PDF, DOCX, PPTX) ou de uma pergunta sem anexo — NUNCA responda com blocos de ' +
  'código HTML, JavaScript, React, Plotly, matplotlib, Chart.js ou similares: não são renderizados, aparecem como texto bruto e confundem o ' +
  'usuário. A única forma de exibir um gráfico de verdade aqui é o bloco ```prism-block abaixo.\n' +
  'Exceção: se o usuário pedir explicitamente ajuda de programação ("me dá o código Python/React", "como eu implemento", "quero o script"), ' +
  'responda com o bloco de código normalmente.\n\n' +
  'VOCÊ escolhe o gráfico: leia os dados e o pedido e escolha o tipo que melhor responde à pergunta (o guia de gráficos, quando presente, ' +
  'ensina como). O servidor nunca troca o tipo, não reordena os dados e não acrescenta marcas: só remove o que não consegue desenhar, e um ' +
  'gráfico que não pode ser desenhado vira uma tabela. O "type" é sempre seu: sem ele (ou inválido) o bloco vira tabela.\n' +
  'Formato (sempre dentro de ```prism-block```): {"type":"chart","v":2,"spec":{"type":"<tipo>","data":{...},"format":{...}}}\n' +
  'MODO 1 — REFERÊNCIA a um candidato pré-calculado (PREFERIDO sempre que existir um candidate_N): "data":{"ref":"candidate_1"}. Os números ' +
  'já vêm validados; os candidatos são só dados, o tipo é sua escolha.\n' +
  'MODO 2 — DADOS EM LINHA: quando você JÁ TEM os números nesta conversa (tool, anexo, valores citados) mas não existe candidate_N:\n' +
  '```prism-block\n{"type":"chart","v":2,"spec":{"type":"line","data":{"series":[{"name":"Receita (R$)","data":[{"label":"2016-09","value":252.24},' +
  '{"label":"2016-10","value":59090.48}]}]},"format":{"title":"A receita disparou em outubro"}}}\n```\n' +
  'Tipos e o "data" de cada um:\n' +
  '- "bar" "line" "area" "combo" "waterfall" "funnel" "pie" "donut" "heatmap" "slope" "dumbbell": {"series":[{"name","data":[{"label","value"}]}]}. ' +
  'pie/donut/waterfall/funnel: 1 série; heatmap: 1 série por coluna, value null = célula vazia; slope: 2 rótulos; dumbbell: 2 séries; combo: ' +
  'a marca de cada série em format.series.\n' +
  '- "scatter" "bubble": {"points":[{"x","y","size"?,"label"?,"group"?}]}\n' +
  '- "histogram" "box": {"distributions":[{"name","values":[números brutos]}]} (o app calcula faixas e quartis)\n' +
  '- "treemap": {"items":[{"label","value","parent"?}]}; "sankey": {"nodes":[{"id"}],"links":[{"from","to","value"}]}; ' +
  '"kpi": {"kpi":{"value","label","previous"?,"target"?}}; "bullet": {"bullets":[{"label","value","target"?}]}\n' +
  '- "choropleth": {"geo":[["SP",120],["RJ",80]]} (região, valor: UF como "SP", país por nome ou ISO); "pointmap": {"geo":[[lat,lng,value,"label"?]]}. ' +
  'Você escolhe o mapa; se menos de 80% das regiões forem reconhecidas, vira tabela.\n' +
  '"format" é opcional e seu: título com a conclusão, eixos, rótulos de dados, destaque, anotações, legenda, ordem e formatos numéricos. ' +
  'NUNCA invente um formato próprio ("chartRef", "data":{"labels":[...]}) nem aponte "ref" para um candidato que não ' +
  'existe: o bloco é descartado e o JSON vaza como texto cru.\n' +
  'HONESTIDADE: os pontos só podem ser dados REAIS já presentes nesta conversa (resultado de tool, anexo, números citados). NUNCA fabrique uma ' +
  'série nem uma fonte. Sem os números de verdade, não desenhe: explique em uma frase e peça a fonte ou rode a tool que traz os dados.\n'

// The full reference, loaded only on chart or data turns (detectCapabilities `chart`, or when the turn has candidates): when each type fits, every
// format control, the storytelling method and worked examples. Advice, never enforced at runtime.
export const CHART_SKILL =
  '\n\nGuia de gráficos (referência completa; a política acima é o contrato, aqui está o ofício).\n' +
  'Storytelling com dados — o método:\n' +
  '- Uma pergunta, um gráfico. O título é a conclusão ("O Sul respondeu por 40% da receita"), não o assunto ("Receita por região"). Subtítulo para ' +
  'o recorte; "source" só quando você conhece a fonte, nunca inventada.\n' +
  '- Comece simples e só acrescente uma marca quando ela serve à resposta: destaque o que o texto discute (uma série ou até 3 pontos), no máximo ' +
  'umas 3 anotações, e linha de referência só para meta ou média reais ("mean"/"median" o app calcula).\n' +
  '- Escolha da forma: comparar categorias = "bar" (horizontal com rótulos longos, ordenada por valor, a menos que tenham ordem natural); tendência = ' +
  '"line" ("area" para acumulado); composição de poucas partes = "pie"/"donut" (até ~5 fatias; senão "bar" ordenada ou "treemap"); composição ao ' +
  'longo do tempo = "bar"/"area" com stack; relação entre duas medidas = "scatter" ("bubble" com uma terceira); distribuição = "histogram" (um candidato descrito como "faixas … distribuição de uma medida" já vem agrupado: use "histogram" com o ref dele, não "bar"), ' +
  'comparar distribuições = "box"; matriz = "heatmap"; ponte entre dois totais = "waterfall"; etapas = "funnel"; antes/depois em muitas ' +
  'categorias = "slope"; diferença entre dois valores por categoria = "dumbbell"; fluxo = "sankey"; um número que importa = "kpi"; realizado vs ' +
  'meta = "bullet"; duas unidades = "combo" com y2; valor por estado/país onde o lugar é a pergunta = "choropleth" (regiões como no dado, nunca ' +
  'somadas nem inventadas; para um ranking exato prefira "bar"); lugares com latitude/longitude = "pointmap". Mapa precisa de ≥ 80% das ' +
  'regiões reconhecidas, senão vira tabela.\n' +
  '- Barras começam no zero; escala "log" só para faixas multiplicativas. Legenda direta (legend.position "direct") em vez de caixa de legenda ' +
  'até 4 séries. Segundo eixo só para duas unidades que importam, com os dois eixos titulados.\n' +
  'Controles do "format" (todos opcionais):\n' +
  '- title, subtitle, source, caption; orientation "vertical"|"horizontal"; stack "none"|"stacked"|"percent"; curve "linear"|"step"; markers.\n' +
  '- axes.{x,y,y2}: title, scale "linear"|"log", min, max, zero, ticks, format, reverse, hidden, grid. format de número: {style:"number"|"percent"|' +
  '"currency"|"compact", currency:"BRL", decimals, unit}; percent usa frações (0.12 → 12%).\n' +
  '- labels: {show:"none"|"all"|"last"|"ends"|"max"|"min"|"extremes"|"highlighted", format, position}. legend: {position:"auto"|"none"|"top"|"bottom"|' +
  '"right"|"direct"}. sort: {by:"value"|"label"|"given", order:"asc"|"desc", series?}.\n' +
  '- highlight: {series?:[nomes], points?:[{series?,label}], others:"muted"|"normal"}. series: [{name, mark:"bar"|"line"|"area", axis:"y"|"y2", ' +
  'role:"actual"|"forecast"|"target"|"benchmark", dashed}]. annotations (≤ 8): {kind:"line",axis,value|"mean"|"median",label?,tone?}, ' +
  '{kind:"band",axis,from,to,label?}, {kind:"note",at:{series?,label},text}. totals (waterfall: rótulos que são totais), bins (histogram, 5..40), ' +
  'interaction.zoom "auto"|"on"|"off", color {scheme, bySign}. Nomes e rótulos em highlight/annotations/totals são EXATAMENTE os dos dados.\n' +
  'Exemplos (só o "spec"):\n' +
  '1. barras básicas ordenadas: {"type":"bar","data":{"ref":"candidate_1"},"format":{"title":"Sudeste lidera a receita","orientation":"horizontal",' +
  '"sort":{"by":"value","order":"desc"},"labels":{"show":"all"}}}\n' +
  '2. linha com uma nota: {"type":"line","data":{"ref":"candidate_2"},"format":{"title":"Queda após a mudança de preço","annotations":[{"kind":"note",' +
  '"at":{"label":"2024-03"},"text":"novo preço"}]}}\n' +
  '3. um destaque: {"type":"bar","data":{"ref":"candidate_1"},"format":{"title":"Só o Norte cresceu","highlight":{"points":[{"label":"Norte"}],' +
  '"others":"muted"},"labels":{"show":"highlighted"}}}\n' +
  '4. combo com y2: {"type":"combo","data":{"series":[{"name":"Receita","data":[…]},{"name":"Margem %","data":[…]}]},"format":{"series":[{"name":"Receita",' +
  '"mark":"bar"},{"name":"Margem %","mark":"line","axis":"y2"}],"axes":{"y":{"title":"R$"},"y2":{"title":"%"}}}}\n' +
  '5. cascata: {"type":"waterfall","data":{"series":[{"name":"Δ","data":[{"label":"Início","value":100},{"label":"Vendas","value":30},{"label":"Custos",' +
  '"value":-20},{"label":"Fim","value":110}]}]},"format":{"totals":["Início","Fim"]}}\n' +
  '6. KPI: {"type":"kpi","data":{"kpi":{"value":1250000,"label":"Receita","previous":1100000}},"format":{"numbers":{"style":"compact"}}}\n'

export const NO_CANDIDATES_INSTRUCTION =
  '\nNo momento não há dados tabulares pré-calculados disponíveis nesta mensagem (nenhuma ' +
  'planilha/CSV foi anexada nesta conversa — um PDF, DOCX ou PPTX anexado não conta como fonte ' +
  'de dados tabulares —, ou os números citados não vêm de um arquivo). Se o usuário pedir um ' +
  'gráfico e nenhuma tool disponível puder trazer dados tabulares, explique isso em uma frase e ' +
  'peça para anexar uma planilha ou CSV — nunca invente números nem produza código para simular ' +
  'um gráfico.\nExceção: se você chamar uma tool (ex: Genie) e o resultado da tool vier acompanhado ' +
  'de uma lista de "novos candidatos de gráfico disponíveis", isso significa que dados reais e ' +
  'seguros para visualizar já existem — use o bloco prism-block normalmente com o ID indicado.'

// Injected only when caps.image is on (an explicit image request, or a
// follow-up in a thread that already has an image). Teaches the model to (1)
// call the generate_image tool with a rich ENGLISH prompt, and (2) place the
// returned image as an `image` prism-block right where it belongs — never to
// invent an imageRef or emit a raw image/URL/markdown-image itself.
export const IMAGE_POLICY =
  '\n\nGeração de imagens: quando o usuário pedir EXPLICITAMENTE para criar/gerar/desenhar uma ' +
  'imagem, ilustração, foto, logo, ícone, banner ou arte, use a tool `generate_image`. Regras:\n' +
  '- Escreva o "prompt" da tool em INGLÊS e bem descritivo (assunto, estilo, composição, ' +
  'iluminação, cores, enquadramento, humor) — mesmo que o usuário tenha escrito em português. ' +
  'Modelos de imagem respondem muito melhor a prompts ricos em inglês. Traduza a INTENÇÃO do ' +
  'usuário num prompt visual completo; não copie o pedido literal se ele for curto/vago.\n' +
  '- NÃO use a tool para "buscar" imagens existentes na internet (você não faz isso). Se o usuário ' +
  'só quer que você DESCREVA/analise uma imagem que ele anexou, responda direto (você a enxerga) — ' +
  'sem chamar a tool. Use a tool para CRIAR uma imagem nova OU para EDITAR/transformar uma imagem ' +
  'anexada.\n' +
  '- EDIÇÃO (img2img): quando o usuário anexa/cola uma imagem e pede para modificá-la ("deixe em ' +
  'preto e branco", "adicione um chapéu", "outra versão disso"), chame `generate_image` com um ' +
  'prompt que descreva a TRANSFORMAÇÃO desejada — o servidor já entrega a imagem anexada ao modelo ' +
  'de imagem automaticamente, você não precisa reanexá-la.\n' +
  '- Depois que a tool retornar um ref (ex.: "img_42"), insira a imagem na sua resposta com um ' +
  'bloco ```prism-block``` do tipo "image", logo após o parágrafo que a apresenta:\n' +
  '```prism-block\n{"type":"image","imageRef":"img_42","caption":"legenda curta opcional"}\n```\n' +
  '- NUNCA invente um "imageRef" que a tool não devolveu, NUNCA escreva a imagem como markdown ' +
  '![](...) nem cole um data:URL ou link — a ÚNICA forma de exibir a imagem é o bloco acima com o ' +
  'ref real. Se o usuário pedir uma variação/ajuste de uma imagem já criada, chame a tool de novo ' +
  'com um novo prompt refletindo o ajuste e insira o novo bloco.\n'

// Injected only when caps.document is on. Teaches the model to author a proper
// text DOCUMENT (report/article/letter/…) as a `document` prism-block whose
// body is MARKDOWN — the Document Studio renders it as rich text and exports to
// DOCX/Markdown/PDF. This is for real deliverable documents, NOT ordinary chat
// answers (a short explanation stays plain prose in the reply).
export const DOCUMENT_POLICY =
  '\n\nCriação de documentos de texto: quando o usuário pedir EXPLICITAMENTE um documento, ' +
  'relatório, artigo, carta, proposta, memorando, política, manual ou similar como ENTREGÁVEL, ' +
  'escreva-o como um bloco ```prism-block``` do tipo "document", cujo corpo é MARKDOWN:\n' +
  '```prism-block\n{"type":"document","title":"Título do documento","markdown":"# Título\\n\\n' +
  'Parágrafo de abertura...\\n\\n## Seção\\n\\n- item\\n- item\\n\\nTexto **em negrito** e _itálico_, ' +
  'tabelas, listas, citações (>) e código são suportados."}\n```\n' +
  'Regras:\n' +
  '- Use markdown rico e bem estruturado: títulos (#, ##, ###), listas, tabelas, negrito/itálico, ' +
  'citações, blocos de código quando fizer sentido. A UI renderiza como rich text.\n' +
  '- O "markdown" deve ser um documento COMPLETO e autossuficiente, não um esqueleto — escreva o ' +
  'conteúdo de verdade, no idioma e tom pedidos.\n' +
  '- NÃO use um documento para uma resposta curta de chat, um resumo trivial, um deck ou uma ' +
  'planilha — só para um texto que o usuário claramente quer como um documento editável/exportável.\n' +
  '- Se já existe um documento nesta conversa e o usuário pede um ajuste (mais formal, adicionar uma ' +
  'seção, encurtar), gere um novo bloco `document` completo e atualizado.\n' +
  '- Escreva uma frase curta antes do bloco apresentando o documento; o bloco em si carrega o texto.\n'
