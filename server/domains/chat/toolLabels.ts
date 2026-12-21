// The chip label of a tool call (shown before and after the tool runs), split out of server/domains/chat/turn.ts so the model↔tool loop
// (server/domains/chat/modelToolLoop.ts) and the turn both use it without importing each other. Deterministic: no model call.
// Loose: express/db/gateway payloads are untyped JS; this conversion adds types without changing runtime.
type Loose = any

// Turns a tool call's own arguments into a short, human-readable subject for
// the chip title — deterministic, zero-latency, no extra LLM call (títulos de
// embrulho devem sair do que já temos, não de uma chamada de modelo — o modelo
// rápido de título já é o Haiku 5.5, mas nem isso precisa entrar no caminho
// crítico do turno). Genie/Genie One carry the user-facing `question`; Python
// carries `code` (we lift a leading comment or the first meaningful line).
// Label text helpers, shared by summarizeIntent and toolCallLabel.
const clean = (s: Loose) =>
  String(s || '')
    .replace(/\s+/g, ' ')
    .trim()
const truncate = (s: Loose, n = 72) => {
  const t = clean(s)
  if (t.length <= n) return t
  // cut on a word boundary, drop trailing punctuation, add an ellipsis
  return t.slice(0, n).replace(/\s+\S*$/, '').replace(/[.,;:!?-]+$/, '') + '…'
}

function summarizeIntent(args: Loose = {}) {
  // strip common lead-ins that add no information to a title
  const stripLeadIn = (s: Loose) =>
    clean(s).replace(
      /^(me\s+)?(diga|d[êe]|mostre|traga|liste|calcule|qual\s+(é|e|foi)?|quais\s+(são|sao)?|quanto[s]?|como|preciso\s+(de|saber)|gere|monte|fa[çc]a|busque|buscar|encontre)\b[:,\s]*/i,
      ''
    )
  if (args.question) {
    const q = stripLeadIn(args.question) || clean(args.question)
    return truncate(q)
  }
  if (args.query) return truncate(clean(args.query))
  if (args.code) {
    const lines = String(args.code).split('\n').map((l) => l.trim())
    // a leading comment usually states intent better than the first statement
    const comment = lines.find((l) => l.startsWith('#'))
    if (comment) return truncate(comment.replace(/^#+\s*/, ''))
    const firstStmt = lines.find((l) => l && !l.startsWith('#') && !l.startsWith('import '))
    if (firstStmt) return truncate(firstStmt)
  }
  return ''
}

// Composes the chip label shown before/after a tool runs. The base name is the
// tool family (Genie One, Python, …); the suffix is the intent summary and/or
// the concrete data source (a Genie space, a VS index) when we know it, so a
// sequence of same-family calls (Genie One → 4× Python) is distinguishable at a
// glance without expanding each box. Deterministic — see summarizeIntent.
// Chip names by language (product names such as Python, Genie, Genie One and
// Vector Search stay as they are). An unknown language falls back to pt, the
// app's authored default, like serverMsg.
const TOOL_CHIP_NAMES: Loose = {
  pt: {
    imageGen: 'Gerador de imagem', webSearch: 'Busca na web', webFetch: 'Leitura de página', unavailable: 'indisponível',
    'Create deck': 'Criar apresentação', 'Update deck': 'Atualizar apresentação',
    'Create spreadsheet': 'Criar planilha', 'Update spreadsheet': 'Atualizar planilha',
    'Create document': 'Criar documento', 'Update document': 'Atualizar documento',
  },
  en: {
    imageGen: 'Image Generator', webSearch: 'Web Search', webFetch: 'Web Fetch', unavailable: 'unavailable',
    'Create deck': 'Create deck', 'Update deck': 'Update deck',
    'Create spreadsheet': 'Create spreadsheet', 'Update spreadsheet': 'Update spreadsheet',
    'Create document': 'Create document', 'Update document': 'Update document',
  },
  es: {
    imageGen: 'Generador de imágenes', webSearch: 'Búsqueda web', webFetch: 'Lectura de página', unavailable: 'no disponible',
    'Create deck': 'Crear presentación', 'Update deck': 'Actualizar presentación',
    'Create spreadsheet': 'Crear hoja de cálculo', 'Update spreadsheet': 'Actualizar hoja de cálculo',
    'Create document': 'Crear documento', 'Update document': 'Actualizar documento',
  },
}

export function toolCallLabel(resolver: Loose, args: Loose, fallbackName: Loose, lang = 'pt') {
  const names = TOOL_CHIP_NAMES[lang] || TOOL_CHIP_NAMES.pt
  const withParts = (base: Loose, ...parts: Loose[]) => {
    const tail = parts.map((p) => (p || '').trim()).filter(Boolean).join(' · ')
    return tail ? `${base} · ${tail}` : base
  }
  const intent = summarizeIntent(args)
  switch (resolver?.kind) {
    case 'python':
      return withParts('Python', intent)
    case 'image-gen':
      // the tool's own prompt (english) is long: just the tool name
      return names.imageGen
    case 'genie':
      return withParts('Genie', intent || resolver.ref?.title, intent ? resolver.ref?.title : '')
    case 'genie-one':
      return withParts('Genie One', intent)
    case 'vector-search':
      return withParts('Vector Search', intent, resolver.ref?.indexName)
    case 'web-search':
      return withParts(names.webSearch, intent)
    case 'web-fetch':
      return withParts(names.webFetch, args?.url ? truncate(args.url, 80) : intent)
    case 'mcp-external':
      return withParts(resolver.label || resolver.ref?.connectionName || 'MCP', resolver.mcpToolName)
    case 'mcp-external-error':
      return `${resolver.label || resolver.connectionName} · ${names.unavailable}`
    case 'agent':
      // the catalog name (sanitised at build time), then what was asked
      return withParts(`@${resolver.label || 'agent'}`, args?.message ? truncate(args.message, 60) : '')
    default: {
      const name = resolver?.ref?.name
      return (name && names[name]) || name || fallbackName || 'tool'
    }
  }
}
