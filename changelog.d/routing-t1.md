### Changed

- **O catálogo conhece o nível de raciocínio `none` (sem pensar), a partir de uma sonda ao vivo.** Só os
  modelos que aceitaram `none` e deixaram de raciocinar o recebem: GPT-6.1 Terra, GPT-6 Luna, GPT-5.6
  Luna/Terra/Sol e Kimi K3 (`reasoning_effort: 'none'`), e os Claude Haiku 5.5, Sonnet 5 e Opus 5
  (`thinking: disabled`) e Sonnet 5.5 (`thinking: between_tools`). Omitir `thinking` não desliga o
  raciocínio em nenhum Claude, e o Opus 5.5 não tem como desligar. Os níveis que o usuário escolhe (baixo,
  médio, alto) e o corpo enviado a cada modelo não mudam; `none` não é aceito vindo do cliente
  (`server/llm.ts`, `scripts/probe/reasoning-effort.mjs`, `docs/probe/`).
