### Added

- **Fontes, citações numeradas e valores provisórios no chat (cliente).** A resposta ganha uma faixa de fontes
  acima do texto (cartões numerados, na ordem em que foram citadas; as consultadas e não citadas ficam atrás de
  "+N consultadas", e sem nenhuma citação os cartões aparecem sem número). No texto, cada citação vira um chip
  numérico e cada valor provisório ganha sublinhado pontilhado. Chip, cartão e valor abrem um popover acessível
  (botão com `aria-expanded`/`aria-controls`; Enter ou Espaço abre, Esc fecha e devolve o foco, Tab entra nos
  links; o mouse abre depois de ~150 ms e mantém aberto sobre o popover). O bloco `uncertainty` aparece como
  cartão de confiança com medidor de 3 passos, sem botão de aviso. Durante o streaming, marcadores incompletos
  ficam ocultos e ids desconhecidos não geram chip; mensagens antigas com `{{cite:n}}` e sem fontes continuam
  legíveis. Copiar, ouvir e exportar em PDF usam o texto sem marcadores (o valor provisório permanece).
  Nada faz requisição externa: sem favicons, sem prefetch; o link de uma página web só abre ao clicar, com
  `rel="noopener noreferrer"` e `referrerpolicy="no-referrer"`. Textos em en, pt-BR e es.

### Fixed

- **Marcadores estruturais dentro de código ficam literais no chat.** `{{block:N}}`, `{{toolcall:ID}}`, `{{cite:n}}`,
  `{{unc:…}}` e `[[…]]` dentro de um trecho de código ou de um bloco cercado agora aparecem como texto, em vez de
  renderizar um bloco ou um chip de verdade; a cópia e o "ouvir" seguem a mesma regra.
- **Marcadores de citação incompletos nunca aparecem durante o streaming, qualquer que seja o tamanho.** A retenção
  do trecho final deixou de usar um limite fixo e passou a seguir a gramática do marcador (até 24 fontes, valor de
  até 40 caracteres); texto comum depois de `[[` continua aparecendo na hora.
