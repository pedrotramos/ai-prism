### Added

- **Preferência "Mostrar nível de confiança".** Em Configurações → Preferências, cada pessoa decide se o chat destaca os
  valores provisórios (sublinhado pontilhado) e mostra o bloco de confiança que os explica. Vem ligada por padrão, é salva
  na conta (tabela `user_preferences`, migração 0033, `GET`/`PUT /api/preferences`) e vale na hora, sem recarregar. O modelo
  continua gerando os dados; só a exibição é controlada, inclusive em conversas compartilhadas, que seguem a preferência de
  quem está vendo.

### Fixed

- **Caixa de confiança alinhada.** Ícone, título e barrinhas ficam na mesma linha e no mesmo eixo vertical, também com
  título longo que quebra em duas linhas (as regras de `.prose-chat h4` e `p` sobrescreviam as do cartão).
- **Rótulo da caixa de confiança no idioma da resposta.** Uma resposta em português mostrava "Confidence: low." quando a
  interface estava em inglês; agora o cartão segue o idioma da resposta ("Confiança: baixa.", "Confianza: baja.").
