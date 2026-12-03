### Fixed

- **O cronômetro da ferramenta agora conta a cada segundo.** Enquanto uma ferramenta roda no chat, o contador
  avançava só a cada ~7 s, quando chegava um aviso de progresso do servidor. Agora ele conta no navegador, a partir
  do início da chamada, e para no tempo final informado pelo servidor. Só o contador é redesenhado a cada
  segundo (`client/src/lib/secondClock.ts`); o resto da mensagem não é tocado.
