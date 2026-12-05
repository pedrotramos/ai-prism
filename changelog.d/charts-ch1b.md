### Fixed

- **O validador de gráficos renderiza exatamente o que o modelo escreveu** (`shared/chartSpecValidate.ts`, D44).
  Antes, dois nomes distintos que compartilhavam os primeiros 60 caracteres eram fundidos, somados ou
  redirecionados: duas colunas de um heatmap viravam uma célula somada, dois grupos de um scatter viravam um,
  e uma referência de formato (`highlight`, `sort`, `annotations`, `totals`) podia apontar para o elemento
  errado. Agora toda chave de identidade (série, categoria, grupo, rótulo de ponto, distribuição, nó, item,
  bullet, região) é comparada pelo texto completo e só é truncada na saída. Em caso de colisão vence o primeiro
  elemento; o seguinte é removido e reportado como `unknown_key` no caminho estrutural, nunca com o texto.
  Repetições exatas num namespace único (série, distribuição, bullet, raiz do treemap, região do mapa, rótulo
  dentro de uma série) também perdem a cópia posterior; células repetidas de heatmap continuam somadas (regra do
  pivô da v1). Referências só resolvem pelo texto completo de um elemento que sobreviveu e saem como o texto de
  saída dele; um rótulo de nó do Sankey deixa de ser alvo de referência.
- **Chaves ausentes, nulas e vazias seguem a mesma regra em todo o validador.** Um `null` explícito onde há
  chave (rótulo de categoria, grupo, pai de treemap, chave de região) remove o elemento com `unknown_key`,
  em vez de virar a chave vazia; um rótulo vazio de ponto de dispersão é uma chave admitida; uma referência
  com série exige que essa série tenha o rótulo; e uma chave de região longa reporta `text_too_long`.
