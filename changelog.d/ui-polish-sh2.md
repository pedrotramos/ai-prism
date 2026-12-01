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
- **A primeira chamada reserva a conversa no banco, com um token, antes da chamada ao modelo auxiliar.** Duas
  instâncias do app nunca enviam o contexto duas vezes: uma reserva só pode ser retomada depois do prazo máximo de uma
  consulta ao Genie (5 min) mais uma margem de 1 min, só quem tem o token grava a conversa (a chamada que perdeu a
  reserva responde sem contexto e não substitui a conversa da vencedora; a conversa Genie dela não é guardada) e,
  se o banco falhar ao reservar ou ler, nenhum resumo é enviado e a pergunta simples segue. Uma falha terminal do
  Genie One agora é erro (não um resultado); a pergunta só é reenviada sem o contexto quando o Genie devolve o tipo de
  erro estruturado de tamanho ou contexto, nunca por texto.
- Rodada final: a reserva é renovada antes de cada consulta ao Genie (a com contexto e a de reserva sem contexto), então
  cada uma tem o prazo cheio; só o tipo de erro estruturado de tamanho ou contexto reenvia a pergunta (um 4xx sozinho,
  como um 403, é um erro comum, perguntado uma vez); e uma reserva sem token deixou de existir: só quem tem o token a preenche.
