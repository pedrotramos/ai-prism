### Added

- **Preferência "Mostrar nível de confiança".** Em Configurações → Preferências, cada pessoa decide se o chat destaca os
  valores provisórios (sublinhado pontilhado) e mostra o bloco de confiança que os explica. Vem ligada por padrão, é salva
  na conta (tabela `user_preferences`, migração 0033, `GET`/`PUT /api/preferences`) e vale na hora, sem recarregar. O modelo
  continua gerando os dados; só a exibição é controlada, inclusive em conversas compartilhadas, que seguem a preferência de
  quem está vendo.

### Fixed

- **Caixa de confiança alinhada.** Ícone, título e barrinhas ficam na mesma linha e no mesmo eixo vertical, também com
  título longo que quebra em duas linhas (as regras de `.prose-chat h4` e `p` sobrescreviam as do cartão).
- **Título da caixa de confiança com dois pontos em todos os idiomas.** Em português e espanhol o título saía sem o
  "Confiança {nível}." com dois pontos que o inglês já tinha; agora é "Confiança: baixa." / "Confianza: baja." / "Confidence: low.",
  sempre no idioma da interface (como o popover).
