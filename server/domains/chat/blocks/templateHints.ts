import { effectiveLogoMarks } from '../../../../shared/logoMarks.ts'
import { type Json } from './types.ts'

// Asset-kind gates shared by the model-facing hint (below) — the single place
// that decides what the model may reference. `watermark` assets (recurring page
// logos/brand marks mined from the template, see classifyMedia in
// DeckTemplatesSettings.jsx) are NEVER usable: a generated deck must never
// carry a watermark, neither as an icon nor as a slide image.
// Legacy assets saved before `kind` existed count as icons.
export function usableIconAssets(template: Json) {
  return (template?.iconAssets || []).filter((a: Json) => !a.kind || a.kind === 'icon')
}
export function usableImageAssets(template: Json) {
  return (template?.iconAssets || []).filter((a: Json) => a.kind === 'image')
}

// True when the active design system carries enough mined/imported material to
// have a real visual LANGUAGE of its own (its own slide compositions, a
// declared type scale, a decorative motif, component specimens) — not just 4
// colors + a logo. For these, the generator should COMPOSE to match the DS
// (freeform-first) instead of pouring content into fixed semantic skeletons
// that make every DS look the same. See templateComposition below.
export function hasRichDesignSystem(template: Json) {
  if (!template) return false
  return !!(
    template.previewSlides?.length ||
    template.dsCards?.length ||
    template.dsCardsMeta?.length ||
    template.minedStyle?.titlePt ||
    template.minedStyle?.motif ||
    (template.palette?.length || 0) >= 6
  )
}

// The DS's COMPOSITION brief: distills the mined/imported material into a
// description of the design system's own visual language, so the model can
// compose freeform slides that embody THIS brand — not a generic skeleton
// merely repainted. This is the core of "decks adapt to any design system":
// the renderer already applies colors/fonts/plates, but only the model can
// decide COMPOSITION (density, hierarchy, where whitespace goes), and it can
// only do that if it's told what this DS looks like. Everything here is
// derived from real mined data — never invented.
function templateComposition(template: Json) {
  if (!hasRichDesignSystem(template)) return ''
  const mined = template.minedStyle || {}
  const lines = []

  // typographic personality: the title/body point-size contrast mined from the
  // master. A high ratio → dramatic, editorial type (big headlines, sparse
  // slides); a low ratio → dense, uniform, corporate type.
  if (mined.titlePt && mined.bodyPt) {
    const ratio = mined.titlePt / mined.bodyPt
    const feel = ratio >= 3 ? 'DRAMÁTICA (títulos enormes, slides arejados, muito espaço em branco)'
      : ratio >= 2 ? 'equilibrada (títulos claramente dominantes, densidade média)'
      : 'sóbria/densa (contraste tipográfico baixo, muita informação por slide)'
    lines.push(`- Personalidade tipográfica ${feel}: título ~${Math.round(mined.titlePt)}pt vs corpo ~${Math.round(mined.bodyPt)}pt. Respeite essa proporção de contraste no CSS dos slides.`)
  }

  // the DS's OWN slides (mined structures) — the strongest signal of how this
  // brand composes: how many points per slide, whether it leans on imagery,
  // and the actual voice of its headings. A handful of real examples teaches
  // the model this DS's rhythm far better than any adjective.
  const ps = (template.previewSlides || []).filter((s: Json) => s.title || s.bullets?.length)
  if (ps.length) {
    const avgBullets = ps.reduce((a: Json, s: Json) => a + (s.bullets?.length || 0), 0) / ps.length
    const imgShare = ps.filter((s: Json) => s.imageDataUrl || s.imageMediaPath).length / ps.length
    const density = avgBullets <= 2 ? 'ENXUTA (poucas linhas por slide, uma ideia por slide)'
      : avgBullets <= 4 ? 'moderada (3–4 pontos por slide)'
      : 'densa (listas longas)'
    lines.push(`- Densidade de conteúdo ${density}; ${imgShare >= 0.4 ? 'forte apoio em imagens/visuais' : 'predominantemente tipográfica'}.`)
    const examples = ps.slice(0, 5).map((s: Json) => {
      const b = (s.bullets || []).slice(0, 3).map((x: Json) => x.slice(0, 60))
      return `  · "${(s.title || '').slice(0, 80)}"${b.length ? ` — ${b.join(' | ')}` : ''}`
    })
    if (examples.length) {
      lines.push('- Slides REAIS deste design system (imite a estrutura e o ritmo, não copie o conteúdo):\n' + examples.join('\n'))
    }
  }

  // BUNDLE specimens (Claude Design imports): the design system's own slide/
  // component compositions, mined as HTML cards. Their group+title+description
  // is the bundle's equivalent of previewSlides — the strongest signal of how
  // THIS brand composes a slide. We list the slide/template-flavored ones so
  // the model models its freeform composition on the DS's real specimens.
  const specimens = template.dsCardsMeta || (template.dsCards || []).map((c: Json) => ({ group: c.group, title: c.title, description: c.description }))
  const slideSpecs = specimens.filter((c: Json) => /slide|template|deck|layout|capa|cover|section|divis/i.test(`${c.group} ${c.title}`))
  const pool = (slideSpecs.length ? slideSpecs : specimens).slice(0, 8)
  if (pool.length) {
    lines.push(
      '- Composições REAIS deste design system (specimens do bundle — modele os slides freeform ' +
      'nesta linguagem de layout, não copie o texto):\n' +
      pool.map((c: Json) => `  · ${c.group ? `[${c.group}] ` : ''}${(c.title || '').slice(0, 80)}${c.description ? ` — ${(c.description).slice(0, 90)}` : ''}`).join('\n')
    )
  }

  if (!lines.length) return ''
  return (
    '\n\n=== LINGUAGEM DE COMPOSIÇÃO DESTE DESIGN SYSTEM (adeque os slides a ELE) ===\n' +
    'Este design system tem uma identidade visual PRÓPRIA. Um deck genérico repintado com as ' +
    'cores dele NÃO basta — a COMPOSIÇÃO (hierarquia, densidade, onde vai o espaço em branco, ' +
    'como os elementos se agrupam) precisa parecer nativa desta marca. Guie-se por estas ' +
    'características mineradas do próprio design system, reproduzindo-as no HTML que flui:\n' +
    lines.join('\n') +
    '\n\nDENSIDADE (calibre de deck profissional) — abaixo do título, a área de conteúdo deve ser ' +
    'preenchida com uma COMPOSIÇÃO estruturada (flexbox/grid), não um bloco de texto solto. ' +
    'Prefira, conforme o conteúdo: grade de 2–4 cards para pilares/capacidades; faixa de 2–4 ' +
    'métricas grandes para KPIs; diagrama multi-coluna ligado por setas para arquiteturas/fluxos; ' +
    'matriz de comparação para trade-offs. Distribua os blocos pela largura toda, mantenha ' +
    'gaps/paddings consistentes e alinhe as bordas. Cada slide de conteúdo deve sair CHEIO de ' +
    'conteúdo real — um slide com só um título ou uma placa vazia é uma falha. ' +
    'ÍCONES são OPCIONAIS, não obrigatórios: um ícone só entra num card quando existe um ativo do ' +
    'DS (ou, na falta dele, um glifo simples) que representa DE VERDADE aquele item — caso contrário, ' +
    'o card fica só com rótulo + texto, o que é perfeitamente profissional. Um bom deck do DS usa ' +
    'ícones com PARCIMÔNIA; não force um ícone em cada card só para preencher.'
  )
}

// A short addendum steering a deck toward the user's selected template. When
// the DS is just colors + a logo, this only nudges wording/tone (the renderer
// already applies the visual side). When the DS is rich, templateComposition
// (above) additionally steers the COMPOSITION so the deck looks native to the
// brand rather than a repainted generic skeleton.
export function templateHint(template: Json) {
  if (!template || (!template.name && !template.styleNotes && !template.brandRules && !template.iconAssets?.length && !template.minedStyle?.diagrams?.length)) return ''
  const rich = hasRichDesignSystem(template)
  const parts = []
  if (template.name) parts.push(`modelo selecionado: "${template.name}"`)
  if (template.styleNotes) parts.push(`notas de estilo: ${template.styleNotes}`)
  // ceiling removed for rich DS: telling the model "visual is automatic, only
  // adjust tone" is exactly what makes every DS look the same — for a DS with
  // its own visual language, the model must own composition (templateComposition).
  let hint = rich
    ? `\n\nO usuário tem um design system ativo, com identidade visual própria (${parts.join('; ') || 'sem nome'}). ` +
      'Cores, fontes e logo são aplicados automaticamente, mas isso é só a superfície — a ' +
      'COMPOSIÇÃO dos slides precisa refletir esta marca (ver a linguagem de composição abaixo), ' +
      'não um layout genérico repintado. Ajuste tom, estrutura E composição para condizer com o design system.'
    : `\n\nO usuário tem um design system ativo para os decks (${parts.join('; ') || 'sem nome'}). ` +
      'Cores, fontes e logo já são aplicados automaticamente pelo Estúdio de Slides — ajuste ' +
      'apenas o tom e a estrutura do conteúdo (título, bullets, notas) para condizer com essas ' +
      'notas de estilo quando fizer sentido.'
  if (template.brandRules) {
    // the design-system bundle's own README (condensed at import — see
    // dsImport.js condenseReadme): brand voice, casing, color/type rules.
    // This is COPY guidance (how headlines/bullets/notes should sound), the
    // visual side is already applied by the renderer.
    hint +=
      '\n\nRegras de marca do próprio design system (siga-as na REDAÇÃO do deck — voz, casing, ' +
      'tom; a parte visual já é automática):\n---\n' +
      template.brandRules +
      '\n---'
  }
  // === ASSETS REAIS DO DESIGN SYSTEM (motor HTML) ===
  // Colors and fonts ride CSS tokens; raster/vector assets can't, so the model
  // references a real DS asset by id via `<img data-ds-asset-id="ID">` (the
  // renderer swaps in the brand's real inlined art — see client deckAssets.js).
  // This is the ONLY correct way to place brand imagery in the pure-HTML engine.
  const icons = usableIconAssets(template)
  const illustrations = (template.iconAssets || []).filter((a: Json) => a.kind === 'illustration')
  const images = usableImageAssets(template)
  // logos the admin MARKED among the uploaded assets; the importer's guess only stands in when nothing was curated
  const logos = effectiveLogoMarks(template)
  const hasAnyAsset = icons.length || illustrations.length || images.length || logos.length

  if (hasAnyAsset) {
    hint +=
      '\n\n=== ATIVOS VISUAIS REAIS DESTE DESIGN SYSTEM ===\n' +
      'Para inserir um ativo REAL da marca (ícone, ilustração/motivo, imagem, logo) num slide, ' +
      'use uma tag `<img data-ds-asset-id="ID">` com um dos ids abaixo — o renderizador substitui ' +
      'pelo asset de verdade. Controle o tamanho/posição com CSS (width/height/etc.) como em ' +
      'qualquer <img>. NUNCA escreva `src="..."` você mesmo nem invente um id fora desta lista ' +
      '(um id inexistente some do slide). Ícones/ilustrações do DS NÃO são emoji — a marca nunca ' +
      'usa emoji.'
    if (logos.length) {
      hint += '\n• LOGO da marca: `<img data-ds-logo>` — use na capa e no encerramento (nunca em todo slide). O renderizador escolhe sozinho a variante que contrasta com o fundo do slide.'
      if (logos.some((l) => l.id.startsWith('logo:'))) {
        const VARIANT_PT: Record<string, string> = { color: 'colorida', light: 'clara/branca, para fundo escuro', dark: 'escura/preta, para fundo claro' }
        hint +=
          ' Variantes cadastradas (só use um id explícito se precisar forçar uma variante):\n' +
          logos.map((l) => `  - ${l.id}: ${VARIANT_PT[l.variant] || l.variant}${l.label ? ` — "${l.label}"` : ''}`).join('\n')
      }
    }
    if (icons.length) {
      hint +=
        '\n• ÍCONES do design system (para itens de cards, KPIs, listas — um por item, sem repetir ' +
        'no mesmo slide). REGRA DE PERTINÊNCIA (crítica): só use um id quando o rótulo dele for uma ' +
        'correspondência SEMÂNTICA REAL do conteúdo daquele item. Muitos destes são ícones de ' +
        'PRODUTO/marca (ex.: um produto específico, um logo); um ícone de produto SÓ entra quando o ' +
        'item fala literalmente daquele produto. NÃO pegue um ícone de produto só porque "tem um ' +
        'ícone disponível" — um ícone que não tem relação com o texto confunde mais do que ajuda e ' +
        'parece amador. Na dúvida, não use ícone naquele item. Ids disponíveis (com rótulo):\n' +
        icons.slice(0, 40).map((a: Json) => `  - ${a.id}: "${a.label || 'ícone sem nome'}"`).join('\n')
    }
    if (illustrations.length) {
      hint +=
        '\n• ILUSTRAÇÕES / MOTIVOS decorativos da marca (a arte gráfica do DS — ex.: padrões nodais) ' +
        '— use com MUITA PARCIMÔNIA, como o próprio DS faz: um motivo entra APENAS na capa, num ' +
        'divisor de seção ou no encerramento, para dar identidade — NUNCA em slides de conteúdo ' +
        '(cards, tabelas, KPIs, listas). No MÁXIMO um motivo por slide, e na maioria dos slides ' +
        'NENHUM. Quando usar, coloque UMA num canto/lateral (tipicamente ~300–420px). Use o motivo ' +
        'ORIGINAL do design system; só componha um motivo novo se o usuário pedir explicitamente. ' +
        'Ids disponíveis:\n' +
        illustrations.slice(0, 12).map((a: Json) => `  - ${a.id}: "${a.label || 'ilustração'}"`).join('\n')
    }
    if (images.length) {
      hint +=
        '\n• IMAGENS/FOTOS reais do DS (só quando o rótulo indicar claramente que combina com o ' +
        'slide; rótulos genéricos como "Imagem 3" não dizem nada — nesse caso não use):\n' +
        images.slice(0, 12).map((a: Json) => `  - ${a.id}: "${a.label || 'sem rótulo'}"`).join('\n')
    }
  } else {
    hint += '\n\nEste design system não cadastrou ícones/ilustrações reais — não use `<img data-ds-asset-id>` (não há ids) e NUNCA use emoji.'
  }

  // Anti-invention + anti-misuse rule — the reported bugs (#4/#5): the model
  // used to invent its own brand SVG/motifs; the over-correction then slapped
  // MISMATCHED product icons everywhere. The rule now distinguishes BRAND
  // identity assets (never invent) from CONTENT icons (a plain, on-topic glyph
  // beats a mismatched product icon). Applies whether or not the DS is "rich".
  hint +=
    '\n\nÍCONES, LOGOS E MOTIVOS — regra dura, com uma hierarquia clara de decisão por item:\n' +
    '1. Marca (LOGO e MOTIVOS decorativos): use SEMPRE o ativo REAL do DS (`<img data-ds-logo>` / ' +
    '`<img data-ds-asset-id>`). NUNCA desenhe um logo, um motivo ou um "lockup" da marca em ' +
    'SVG/CSS próprio (círculos, elipses, "blobs", grades de pontos) — isso destrói a identidade ' +
    'visual. Motivos, só com parcimônia e nunca em slides de conteúdo (ver acima).\n' +
    '2. Ícone de um item de conteúdo (card/KPI/lista): PRIMEIRO procure um ícone do DS cujo rótulo ' +
    'combine DE VERDADE com o item e use-o. Se NENHUM ícone do DS combina, você tem duas opções — ' +
    'nesta ordem de preferência: (a) NÃO usar ícone naquele item (rótulo + texto já é profissional); ' +
    '(b) desenhar um ícone SVG SIMPLES, de traço, monocromático na cor de texto/acento do tema, que ' +
    'represente o CONCEITO do item (ex.: um cadeado p/ segurança, uma engrenagem p/ processo). ' +
    'O que você NUNCA deve fazer é forçar um ícone de PRODUTO/marca do DS num item que não fala ' +
    'daquele produto só para "ter um ícone" — um ícone de produto fora de contexto é pior que ' +
    'nenhum ícone. Consistência: se um slide usa ícones SVG próprios, todos os itens daquele grupo ' +
    'seguem o mesmo estilo (não misture ícone de produto do DS com glifo desenhado no mesmo grupo).\n' +
    '(SVG inline sempre correto para GRÁFICOS de dados — barras, linhas, pizza — que são conteúdo.)'

  // the composition brief goes last so it sits closest to where the model
  // starts generating — the freshest, most actionable guidance for a rich DS
  hint += templateComposition(template)
  return hint
}
