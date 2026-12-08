### Added

- **Identidade visual (white-label) em runtime**: nova aba de admin em Configurações →
  Administração → **Identidade visual** para personalizar nome do app, rótulos da sidebar,
  título do navegador, boas-vindas (título, itálico, subtítulo), rodapé, logos (sidebar
  claro/escuro, hero claro/escuro, ícone compacto, favicon), cor de destaque (com override
  para o modo escuro), tema padrão (claro/escuro/sistema), formato dos botões, tipografia
  (fontes curadas) e superfícies opcionais. Vale para todos os usuários na hora, sem novo
  deploy. Tem prévia ao vivo (claro/escuro e no app inteiro), selo de contraste WCAG AA,
  presets e exportar/importar JSON.
- **Tokens derivados com contraste AA**: `shared/branding.ts` deriva `--accent`,
  `--accent-strong`, `--on-accent`, `--accent-soft`, `--accent-text`, `--focus-ring`, `--link`,
  raios e fontes a partir de uma cor, garantindo contraste >= 4.5:1 nos dois temas (inclusive no
  hover). SVGs passam por sanitização (sem `<script>`, `<foreignObject>`, handlers ou URLs
  externas) e todo logo é guardado como `data:` URL, sem hotlink.
- **Agente de identidade visual**: a partir da URL do site da empresa (todos os fetches via
  `safeGet`, com proteção de SSRF) ou de uma pasta/arquivos da marca (`.css`, tokens `.json`,
  `_ds_manifest.json`, `.md`, `.zip`, `.pptx`, logos, screenshots), extrai nome, paleta,
  tipografia, formato dos botões, tema e logos, e sintetiza o tema pelo AI Gateway (com visão
  quando há imagens), com fallback heurístico sem LLM. Só usa como logo a marca da própria
  empresa (link da home, header, config da página, schema.org), descarta logos de parceiros,
  fotos de produto e banners, ignora os tokens padrão de plataformas (VTEX FastStore,
  Bootstrap, Tailwind...), lê as cores do próprio logo e gera a versão escura/branca de um logo
  monocromático para o outro tema.
- **Fontes da marca sem abrir a CSP**: IBM Plex Sans/Serif (já empacotadas) são o padrão; as
  demais fontes curadas passam por um proxy same-origin (`GET /api/branding/fonts.css` e
  `/api/branding/fonts/...`, `server/brandingFonts.ts`) que só aceita famílias do catálogo e
  arquivos `.woff2` do `fonts.gstatic.com`, então a CSP de egress continua só com `'self'`.
- O texto da barra lateral fica vazio por padrão: ao lado do logo da marca aparece a palavra
  "IA" no idioma de cada usuário (IA em português e espanhol, AI em inglês). "IA"/"AI" digitado
  pelo admin, ou no fim do nome do app ("Natura IA"), também segue o idioma de quem vê.
- A cor da marca também assume `--action`/`--on-action` (botões primários, enviar, toasts) e as
  superfícies personalizadas incluem `--raised`, seguindo os tokens do redesign.
- Rotas `GET /api/branding`, `PUT`/`DELETE /api/admin/branding`,
  `POST /api/admin/branding/extract-url` e `POST /api/admin/branding/extract-folder`
  (`server/routes/branding.ts`), com limites de corpo em `server/middleware/security.ts` e
  registro em `ADMIN_MUTATION_ROUTES`.

### Changed

- Usuários que nunca escolheram um tema seguem o tema padrão definido pelo admin
  (`prism-theme-manual` marca a escolha explícita).
- Sem logo de wordmark, a sidebar mostra o ícone da marca em vez do logo do AI Prism.

### Deploy notes

- Sem migração: a identidade fica em `ai_prism.app_settings` (chave `ui_branding`), sob a RLS
  existente (leitura por todo usuário autenticado, escrita só por admin), e cada alteração gera
  `branding.update` / `branding.reset` em `admin_audit`.
