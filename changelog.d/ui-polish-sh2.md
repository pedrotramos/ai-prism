### Added

- **O Genie recebe o contexto do chat quando a conversa dele começa agora.** Quando o primeiro uso do Genie (ou do
  Genie One) de uma pessoa, em um space, num chat que já usou o Genie, abre uma conversa nova, a pergunta segue
  com um contexto curto (até 1.200 caracteres, mensagem total até 2.000, a pergunta sempre inteira e por último).
  O contexto vem só do que a pessoa pode ver: os próprios pedidos e o texto visível das respostas; nunca o
  resultado ou os argumentos de ferramentas, candidatos a gráfico, linhas das fontes, raciocínio, anexos nem os
  pedidos de outros membros. Um resumo de compactação só é reaproveitado se foi feito sem payloads e sem pedidos
  de outros membros; do contrário, uma chamada ao modelo auxiliar rápido (medida no taxímetro como `genie_seed`,
  com o token de quem pergunta) escreve o contexto. O texto enviado fica na chamada da ferramenta
  (`arguments.contextSeed`). Se o Genie recusar a pergunta com contexto, ela é reenviada uma vez sem ele; se o modelo
  auxiliar falhar, vai a pergunta simples. O envio acontece uma vez por (chat, space, pessoa), nos três caminhos
  de turno. `GENIE_CONTEXT_SEED=off` desliga o recurso.
- O primeiro uso reserva a conversa no banco antes da chamada ao modelo auxiliar, então duas instâncias do app nunca
  enviam o contexto duas vezes; uma reserva abandonada por uma queda é retomada depois de 2 minutos, e uma chamada
  que falha devolve a reserva. Uma falha terminal do Genie One agora é erro (não um resultado) e, se for de tamanho ou
  contexto, a pergunta é reenviada sem o contexto.
