### Changed

- **Ícones de Agentes e Custos do mockup.** A navegação lateral e as configurações usam o robô (Agentes) e as
  moedas (Custos) do mockup; lupa, pasta, lua/sol, escudo, plug, usuários, cópia, link e sino também seguem os
  traços do mockup, com a mesma espessura dos demais ícones.
- **Barras de custo alinhadas.** Na aba Custos, o valor e a porcentagem vêm antes da barra, numa coluna fixa
  alinhada à direita: todas as barras começam e terminam no mesmo ponto.
- **Foco do chat no contêiner arredondado.** O anel retangular dentro do campo some; o foco por teclado aparece
  como contorno (cor do token de foco) em volta de todo o contêiner arredondado.
- **Seta dos selects afastada da borda.** Todo `<select>` nativo desenha a mesma seta, recuada da borda, e o
  texto nunca passa por baixo dela (`client/src/index.css`).
- **"Disponível" centralizado com o botão Verificar** na lista de resolução da busca na web (Ferramentas do admin).

### Added

- **Busca na web como ferramenta padrão do menu de ferramentas.** Quando o admin a habilita e algum backend está
  disponível, ela aparece em "Ferramentas ativas" (ícone, nome, descrição, chave), entra na contagem e na pilha
  de ícones do compositor. A chave é por conversa: desligar grava `{ kind: 'web-search', off: true }` e o
  servidor deixa de oferecer `web_search` nesse turno (chat, continuar e regenerar compartilham `prepareTurn`).
  `GET /api/tool-policy` ganhou o campo `webSearch`.
