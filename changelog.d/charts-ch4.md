### Added

- **O modelo reformata um gráfico que já fez, sem reenviar os dados (`update_chart`).** Em outro turno, pedir "destaque o Sul",
  "tire os rótulos" ou "troque para linhas" muda só o tipo e o formato: eixos, rótulos, legenda, destaque, anotações, números,
  cores e título. O formato vai como um patch de mesclagem (um valor novo substitui, `null` remove, uma lista substitui inteira),
  e os dados continuam exatamente os mesmos. Uma chave `data` é recusada com `unknown_key`, um tipo que não cabe nos dados volta
  com a lista `compatible_types`, e o resultado é um gráfico novo logo abaixo do original (`derivedFrom`), que continua na
  conversa. A ferramenta só aparece quando o chat já tem um gráfico, e vale nas três rotas de turno (chat, continuar e regenerar).
- **Isolamento do `update_chart`:** a mensagem de outra pessoa, outra conversa da mesma pessoa, uma mensagem apagada, um gráfico
  que virou tabela e um id malformado dão a mesma resposta "não encontrado".
