import { type Json } from './types.ts'

// Capability detection (progressive disclosure — "skills fase 1"). The deck and
// spreadsheet policies are BIG (~5k and ~2.2k tokens) and the deck template hint
// adds more; sending all of them on every turn means a trivial "quanto é 2+2?"
// pays for the entire deck+spreadsheet+design-system surface it will never use.
// This detects, deterministically and at zero latency, whether a turn is even
// PLAUSIBLY about a deck or a spreadsheet, and the caller only includes the
// heavy policy when it is.
//
// Safety is asymmetric and we lean into it: a FALSE POSITIVE just re-adds tokens
// (harmless); a FALSE NEGATIVE would strip a capability the user wanted (bad).
// So the vocabulary is generous, and — critically — a capability stays ON for
// the whole session once its flow is active (a prior deck/deck-questions or
// spreadsheet block in history, or the answers-marker follow-up), because the
// deck flow is inherently multi-turn (ask → answer → tweak). CHART_POLICY is
// always sent regardless: it's small and it's what stops the model from emitting
// unrenderable Plotly/HTML code for the very common "faça um gráfico" ask.
const DECK_INTENT_RE =
  /\b(apresenta[çc][ãa]o|apresenta[çc][õo]es|apresentar|slides?|slide\s*deck|deck|decks|pitch|pptx|powerpoint|power\s*point|keynote|present(ation|e)|capa\s+do\s+deck|presentaci[oó]n|presentaciones|diapositivas?)\b/i
// Standalone spreadsheet tokens — specific enough that their bare presence is a
// real request (they don't show up as institutional-deck narrative the way
// "planilha"/"clientes" do).
const SPREADSHEET_STRONG_RE =
  /\b(xlsx|excel|workbook|valuation|dcf|fluxo\s+de\s+caixa|proje[çc][ãa]o\s+financeira|modelo\s+(de\s+)?(c[áa]lculo|financeiro|valuation))\b/i
const SPREADSHEET_NOUN_SRC = 'planilhas?|google\\s*sheets?|sheets?|spreadsheet|or[çc]amento|planejamento\\s+financeiro|hojas?\\s+de\\s+c[aá]lculo|hojas?\\s+de\\s+calculo|planillas?'
const SPREADSHEET_NOUN = new RegExp(`\\b(?:${SPREADSHEET_NOUN_SRC})\\b`, 'i')
// "adjust this presentation to the template/design system" — captures the
// re-theming intent even when the word "deck/apresentação" isn't repeated
// (the .pptx attachment already implies the artifact).
const ADJUST_INTENT_RE =
  /\b(ajust\w+|adapt\w+|aplic\w+|reestrutur\w+|padroniz\w+|formatar|reformatar|refazer|converter|transform\w+|adjust|adapt|apply|restructure|reformat|convert|rework)\b/i
// Builds a matcher requiring a create-VERB adjacent to an artifact NOUN (within
// ~4 words, either order). This is the fix for the reported bug where a deck
// briefing that NARRATES "geração de slides, planilhas, documentos, imagens" as
// product features lit up the spreadsheet/image/document capabilities too: a
// bare noun somewhere in a long prompt no longer counts — the verb has to be
// acting ON that noun. Follow-up turns ("gere a planilha") still match, and true
// multi-artifact requests ("crie um deck e uma planilha") match both because the
// verb sits next to each noun. Stickiness (history) covers verb-less follow-ups.
const GAP4 = '(?:\\s+\\S+){0,4}\\s+'
function verbNearNoun(verbSrc: Json, nounSrc: Json) {
  const vn = new RegExp(`\\b(?:${verbSrc})${GAP4}(?:${nounSrc})\\b`, 'i')
  const nv = new RegExp(`\\b(?:${nounSrc})${GAP4}(?:${verbSrc})\\b`, 'i')
  return { test: (t: Json) => vn.test(t) || nv.test(t) }
}
// "generate/create/draw an image/illustration/logo/…" — the image-generation
// tool + policy. Verb must sit next to the image noun (see verbNearNoun).
const IMAGE_CREATE_VERB_SRC = 'gere?|gerar|cri[ae]r?|desenh\\w+|ilustr\\w+|fa[çc]a|fazer|produz\\w+|render\\w+|generate|create|draw|make|render|design|paint|imagine|genera\\w*|crea|dibuja\\w*|dise[ñn]a\\w*|haz\\w*|hacer|produce|imagina\\w*'
const IMAGE_NOUN_SRC = 'imagem|imagens|ilustra[çc][õo]es|ilustra[çc][ãa]o|figuras?|fotos?|fotografias?|desenhos?|artwork|logotipos?|logos?|[íi]cones?|banner|p[ôo]ster|wallpaper|thumbnail|images?|illustrations?|pictures?|photos?|drawings?|logo|icons?|posters?|im[aá]genes|imagen|ilustraci[oó]n|ilustraciones|fotograf[ií]as?|dibujos?|p[oó]sters?'
const IMAGE_INTENT_RE = verbNearNoun(IMAGE_CREATE_VERB_SRC, IMAGE_NOUN_SRC)
// "write/draft a document/report/article/letter/…" — the document-writing
// capability (rich-text Studio + DOCX/MD/PDF export). Verb next to the doc noun.
const DOC_CREATE_VERB_SRC = 'escrev\\w+|redij\\w+|redig\\w+|elabor\\w+|crie|criar|gere?|gerar|produz\\w+|prepar\\w+|monte|montar|rascunh\\w+|write|draft|compose|create|generate|prepare|author|redact\\w+|escrib\\w+|genera\\w*|crea|haz\\w*|hacer|produce|arma\\w*'
const DOC_NOUN_SRC = 'documento|documentos|relat[óo]rios?|artigos?|ensaios?|carta|cartas|of[íi]cio|memorando|memorandos|proposta|propostas|contrato|contratos|pol[íi]tica|pol[íi]ticas|manuais?|especifica[çc][ãa]o|readme|whitepaper|white\\s*paper|briefing|document|documents|reports?|articles?|essays?|letters?|memo|memos|proposals?|contracts?|policy|policies|specs?|specifications?|informes?|art[ií]culos?|ensayos?|propuestas?|especificaci[oó]n|pol[ií]ticas?'
const DOC_INTENT_RE = verbNearNoun(DOC_CREATE_VERB_SRC, DOC_NOUN_SRC)
// Spreadsheet: a strong standalone token OR a create-verb next to a sheet noun.
const SPREADSHEET_CREATE_VERB_SRC = 'gere?|gerar|cri[ae]r?|monte|montar|fa[çc]a|fazer|produz\\w+|prepar\\w+|elabor\\w+|build|create|generate|make|prepare|genera\\w*|crea|haz\\w*|hacer|produce|arma\\w*'
const SPREADSHEET_VERB_NEAR_NOUN = verbNearNoun(SPREADSHEET_CREATE_VERB_SRC, SPREADSHEET_NOUN_SRC)
const SPREADSHEET_INTENT_RE = {
  test: (t: Json) => SPREADSHEET_STRONG_RE.test(t) || SPREADSHEET_VERB_NEAR_NOUN.test(t),
}

// Signals that the user wants THEIR OWN workspace/company data — the only thing
// the company-data tools (Genie One / Genie Spaces / UC functions / vector
// search) are for. The trap the first cut fell into: business nouns like
// "clientes", "vendas", "receita" appear ALL THE TIME as narrative content in an
// institutional deck ("impacto/tração com clientes", "geração de receita") —
// treating a bare noun as a data request lit up Genie One on a deck that never
// needed any data (the reported bug). So a bare business noun is NOT enough. A
// real data request shows one of three stronger signals:
//   1. an unmistakable data-SOURCE reference (Unity Catalog, Genie, a warehouse,
//      "tabela de ...", "nossa base de dados") — those mean querying, period;
//   2. a possessive/scope to the user's org NEXT TO a data noun ("nossa receita",
//      "our sales", "dados da empresa");
//   3. a query/analyze VERB applied to a data noun ("analise as vendas",
//      "puxe o churn", "calcule o consumo").
// An unmistakable data-SOURCE reference — a company data store. These mean
// "query my data", period, wherever they appear.
const DATA_SOURCE = /\b(unity\s*catalog|genie|data\s*warehouse|datamart|lakehouse|tabelas?\s+(do|da|de)\s+\w+|nossa\s+base\s+de\s+dados|nosso\s+banco\s+de\s+dados|our\s+(data\s*)?(warehouse|tables?|database)|nuestra\s+base\s+de\s+datos|base\s+de\s+datos\s+de\s+la\s+empresa)\b/i
// Fragments reused in the proximity patterns below.
const POSSESSIVE = 'nossos?|nossas?|minhas?|meus?|da\\s+empresa|do\\s+neg[óo]cio|our|my|company\'?s|nuestr[oa]s?|mis|de\\s+la\\s+empresa|del\\s+negocio'
const DATA_NOUN_SRC =
  'receitas?|faturamento|vendas?|revenue|sales|pipeline|churn|arr|mrr|ltv|cac|estoques?|invent[áa]rios?|inventory|m[ée]tricas?|metrics?|kpis?|indicadores?|consumo|usage|transa[çc][õo]es|transactions?|pedidos?|orders?|leads?|oportunidades?|opportunities|assinaturas?|subscriptions?|dashboards?|dados|data'
// Spanish data nouns: ONLY for the proximity patterns (possessive/verb next to the noun). They stay out of
// DATA_NOUN_SRC because the gate (shouldClassifyIntent) opens on a bare DATA_NOUN_SRC match, and "datos" /
// "ventas" alone are everyday Spanish chat ("explícame cómo se almacenan los datos").
const DATA_NOUN_ES_SRC = 'ventas?|ingresos|facturaci[oó]n|datos|inventarios?|m[eé]tricas'
const DATA_NOUN_PROX_SRC = `${DATA_NOUN_SRC}|${DATA_NOUN_ES_SRC}`
const DATA_QUERY_VERB_SRC =
  'consult\\w+|puxe?|puxar|busque?|buscar|analis\\w+|calcul\\w+|extrai\\w+|extra[íi]\\w+|traga|trazer|liste?|listar|agrupe?|agrupar|filtre?|filtrar|query|pull|fetch|analy[sz]e|compute|aggregate|consulta\\w*|extrae\\w*|analiza\\w*|calcula\\w*|trae\\w*|saca\\w*'
// PROXIMITY is what separates a real data request from a data noun merely
// MENTIONED in narrative. "nossa receita", "vendas da empresa", "our sales",
// "analise o churn", "puxe os pedidos" — possessive/verb sitting NEXT TO the
// data noun (within ~3 words), in either order. A blob that happens to contain
// "da empresa" (from "design system da empresa") 500 chars away from "clientes"
// no longer counts — which is exactly the reported false positive.
const GAP = '(?:\\s+\\S+){0,3}\\s+'
const POSSESSIVE_NOUN = new RegExp(`\\b(?:${POSSESSIVE})${GAP}(?:${DATA_NOUN_PROX_SRC})\\b`, 'i')
const NOUN_POSSESSIVE = new RegExp(`\\b(?:${DATA_NOUN_PROX_SRC})\\s+(?:de\\s+|do\\s+|da\\s+|of\\s+)?(?:${POSSESSIVE})\\b`, 'i')
const VERB_NOUN = new RegExp(`\\b(?:${DATA_QUERY_VERB_SRC})${GAP}(?:${DATA_NOUN_PROX_SRC})\\b`, 'i')
export function hasDataIntent(userText: Json) {
  const t = String(userText || '')
  if (DATA_SOURCE.test(t)) return true
  if (POSSESSIVE_NOUN.test(t) || NOUN_POSSESSIVE.test(t)) return true
  if (VERB_NOUN.test(t)) return true
  return false
}

function historyHasBlock(history: Json, types: Json) {
  for (const m of history || []) {
    const blocks = m.blocks
    if (Array.isArray(blocks) && blocks.some((b) => types.includes(b?.type))) return true
  }
  return false
}

// HYBRID gating for the cheap intent classifier (see classifyIntent in llm.js).
// The classifier is worth its (tiny) cost/latency only on turns whose intent is
// genuinely ambiguous to the regex router. It is SKIPPED — falling back to the
// fast regexes — on two kinds of turn whose intent is clear by nature:
//   1. Trivial/plain-chat turns with no artifact or data vocabulary at all
//      ("quanto é 2+2?") — running it would only add latency (the reported
//      "stuck in Thinking" pain) for a guaranteed all-false verdict.
//   2. A follow-up TWEAK on an artifact already in the thread, with no fresh
//      artifact noun and a short message ("deixe mais escuro", "mais formal",
//      "outra versão") — the sticky capability already resolves it; the intent
//      is 100% clear by essence (the user's own point about document tweaks,
//      generalized to any artifact).
// Deterministic turns (deck-questions answer) also skip. Everything else — the
// briefings and multi-artifact asks where the regex is unreliable — classifies.
export function shouldClassifyIntent(userText: Json, history: Json, opts: Json = {}) {
  const t = String(userText || '')
  if (/^\s*perguntas respondidas\s*:/i.test(t)) return false
  // a cadence phrasing ("repita a cada hora") has no artifact or data noun, and the regex cannot tell a request from a topic: the classifier decides
  if (hasScheduleSignal(t)) return true
  // an informational question ("I have a question about daily reports", "uma dúvida sobre os relatórios") names an artifact noun without asking for one: the regexes read it, no classifier call
  if (/^\s*(?:i\s+have\s+a\s+(?:quick\s+)?question|quick\s+question|tenho\s+uma\s+d[úu]vida|uma\s+d[úu]vida|tengo\s+una\s+(?:duda|pregunta)|una\s+duda)(?![\p{L}])/iu.test(t) && !DECK_INTENT_RE.test(t) && !SPREADSHEET_STRONG_RE.test(t)) return false
  const maybeArtifact =
    DECK_INTENT_RE.test(t) ||
    SPREADSHEET_STRONG_RE.test(t) ||
    SPREADSHEET_NOUN.test(t) ||
    new RegExp(IMAGE_NOUN_SRC, 'i').test(t) ||
    new RegExp(DOC_NOUN_SRC, 'i').test(t)
  const maybeData = DATA_SOURCE.test(t) || new RegExp(DATA_NOUN_SRC, 'i').test(t)
  // plain chat: no artifact/data signal and no attachment implying one → skip.
  if (!maybeArtifact && !maybeData && !opts.hasPptxAttachment && !opts.hasImageAttachment) return false
  // short tweak on an existing artifact, no fresh artifact noun → skip.
  const hasArtifactHistory = historyHasBlock(history, ['deck', 'deck-html', 'deck-questions', 'spreadsheet', 'image', 'document'])
  if (hasArtifactHistory && !maybeArtifact && t.length < 240) return false
  return true
}

// Returns { deck, spreadsheet } — whether each heavy capability's policy should
// be included this turn. `userText` is the current prompt; `history` is the
// prior thread (each message may carry a `blocks` array).
//
// `opts.classifier` (optional) is the result of the cheap LLM intent classifier
// (llm.js classifyIntent). When present it is AUTHORITATIVE for the per-type
// artifact intents and the data intent — it reads the sentence semantically, so
// it doesn't trip on artifact nouns that appear only as narrative content (the
// reported bug). The regexes below stay as the zero-latency fast-path and as the
// fallback when the classifier wasn't run or failed. Deterministic signals that
// aren't narrative-ambiguous (deck-questions answer, .pptx attachment, image
// attachment) are always honored on top of whichever source we use.
// A chart word in pt, en or es: the guide is worth its tokens even when the data sits in an attachment the sentence does not name.
// A recurring task REQUESTED in the CURRENT message (pt, en, es). A period word alone ("weekly", "semanal", "todo dia") is a topic, not a request, and must not
// load the tool on a plain question (project_latency_and_skills_gating), so the regex asks for intent:
//   1. an explicit scheduling request ("agende", "schedule this", "set up a recurring"), or
//   2. a recurrence ("every Monday", "toda segunda", "todos los lunes", "daily", "semanalmente") TOGETHER with a verb that asks for something to be done or sent.
const L = '(?<![\\p{L}])'
const R = '(?![\\p{L}])'
const WEEKDAYS_RE = 'segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado|domingo|monday|tuesday|wednesday|thursday|friday|saturday|sunday|lunes|martes|mi[eé]rcoles|jueves|viernes'
const SCHEDULE_EXPLICIT_RE = new RegExp(
  `${L}(?:agende|ag[eé]ndame|agendar|agenda\\s+(?:uma|um|isso|essa|esse|esta|este)|programe|programar|programa\\s+(?:esto|eso|una|un)|schedule\\s+(?:this|it|that|a|the|my|me)|set\\s+up\\s+a\\s+(?:recurring|scheduled)|make\\s+(?:this|it)\\s+recurring|create\\s+a\\s+(?:recurring|scheduled)|crie\\s+(?:um\\s+)?agendamento|tarefa\\s+(?:recorrente|agendada)|recurring\\s+task|scheduled\\s+task|tarea\\s+(?:recurrente|programada)|automatize|automate\\s+(?:this|it)|automatiza\\s+(?:esto|eso))${R}`,
  'iu'
)
// A cadence that names its unit ("a cada hora", "toda hora cheia", "todos los días", "every morning", "uma vez por hora", "hora a hora"): enough ON ITS OWN to offer the tool. A false positive
// is cheap (the model just does not call propose_schedule and nothing is scheduled without the click), a miss costs the user a retry, so this leans to offering.
const UNITS_RE = `${WEEKDAYS_RE}|dia|dias|d[ií]a|d[ií]as|semana|semanas|m[eê]s|mes|hora|horas|manh[aã]|tarde|noite|noche|ma[nñ]ana|madrugada|minuto|minutos|fim\\s+de\\s+semana|day|week|weekday|weekdays|weekend|month|hour|morning|afternoon|evening|night|minute`
// a count in digits or in words (pt, en, es) and the units it takes: "a cada 2 horas", "de duas em duas horas", "cada dos horas", "dos veces al día"
const NUM_RE = `(?:\\d+|um|uma|dois|duas|tr[eê]s|quatro|cinco|seis|sete|oito|nove|dez|doze|onze|treze|quatorze|catorze|quinze|dezesseis|dezessete|dezoito|dezenove|vinte|trinta|quarenta|cinquenta|sessenta|one|two|three|four|five|six|seven|eight|nine|ten|twelve|eleven|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|uno|una|dos|tres|cuatro|siete|ocho|nueve|diez|doce|trece|catorce|quince|diecis[eé]is|diecisiete|dieciocho|diecinueve|veinte|treinta|cuarenta|cincuenta|sesenta)`
const NUM_UNIT_RE = 'horas?|hours?|hrs?|h|minutos?|minutes?|mins?|dias?|d[ií]as?|days?|semanas?|weeks?|meses|mes|months?'
const SCHEDULE_CADENCE_RE = new RegExp(
  `${L}(?:(?:tod[oa]s?(?:\\s+(?:as|os|los|las))?|cada|a\\s+cada|every|each)\\s+(?:${UNITS_RE})|(?:a\\s+cada|cada|every|each)\\s+${NUM_RE}\\s*(?:${NUM_UNIT_RE})|de\\s+${NUM_RE}\\s+(?:em|en)\\s+${NUM_RE}\\s*(?:${NUM_UNIT_RE})|(?:a\\s+cada|cada|every|each)\\s+(?:meia\\s+hora|media\\s+hora|half\\s+(?:an\\s+)?hour|(?:um\\s+)?quarto\\s+de\\s+hora|(?:un\\s+)?cuarto\\s+de\\s+hora|quarter\\s+(?:of\\s+an\\s+)?hour)|(?:every|each)\\s+other\\s+(?:day|week|month|hour)|(?:a\\s+cada|cada)\\s+(?:outro|otro)\\s+(?:dia|d[ií]a|semana|m[eê]s|mes|hora)|${NUM_RE}\\s+(?:vezes|veces|times)\\s+(?:por|ao|al|a|per|each)\\s+(?:dia|d[ií]a|hora|semana|m[eê]s|mes|day|hour|week|month)|(?:de\\s+)?hora\\s+(?:a|em|en)\\s+hora|hour\\s+by\\s+hour|uma\\s+vez\\s+(?:por|ao|a)\\s+(?:hora|dia|semana|m[eê]s)|una\\s+vez\\s+(?:por|al|a\\s+la)\\s+(?:hora|d[ií]a|semana|mes)|once\\s+(?:an?|per|every|each)\\s+(?:hour|day|week|month)|twice\\s+(?:an?|per)\\s+(?:hour|day|week))${R}`,
  'iu'
)
// A bare cadence ADVERB ("check this daily", "hourly updates"): a request, unless it is a question about what the word means.
const SCHEDULE_ADVERB_RE = new RegExp(`${L}(?:diariamente|semanalmente|mensalmente|mensualmente|a\\s+diario)${R}`, 'iu')
// "daily", "diário", "weekly"… are adjectives too ("a question about daily reports"): they open scheduling only next to a verb that asks for something, or alone ("daily")
const SCHEDULE_ADJECTIVE_RE = new RegExp(`${L}(?:daily|weekly|monthly|hourly|nightly|di[aá]ri[oa]s?|semanal(?:es)?|mensal|mensais|mensual(?:es)?)${R}`, 'iu')
const SCHEDULE_ASK_VERB_RE = new RegExp(
  `${L}(?:me\\s+(?:mande|envie|avise|diga|traga|lembre|d[eê]|passe|responda)|mande|envie|avise|confira|verifique|consulte|gere|fa[çc]a|prepare|busque|extraia|atualize|answer|respond|responda|repeat|reply|resuma|resumir|res[uú]me(?:me)?|analise|mostre|liste|escreva|crie|compile|resumo|summari[sz]e|analy[sz]e|show|list|write|create|build|compile|make|bring|send|email|check|tell\\s+me|give\\s+me|generate|run|notify|remind|update|keep|get|fetch|pull|m[aá]ndame|env[ií]ame|dime|revisa|consulta|genera|prepara|actualiza|trae|haz|hazme|dame|mu[eé]strame|escribe|crea|gen[eé]rame|resp[oó]ndeme|res[uú]meme|please|por\\s+favor)${R}`,
  'iu'
)
const adjectiveCadence = (text: string) => SCHEDULE_ADJECTIVE_RE.test(text) && (SCHEDULE_ASK_VERB_RE.test(text) || text.trim().split(/\s+/).length <= 2)
const SCHEDULE_DEFINITIONAL_RE = new RegExp(
  `${L}(?:what\\s+(?:does|do|is|are)|what's|o\\s+que\\s+(?:[eé]|significa|quer\\s+dizer)|qu[eé]\\s+(?:es|significa|quiere\\s+decir)|como\\s+funciona\\w*|c[oó]mo\\s+funciona\\w*|how\\s+(?:does|do)|meaning\\s+of|significado\\s+de|explain|explique|explica|expl[ií]came|difference\\s+between|diferen[çc]a\\s+entre|diferencia\\s+entre)${R}`,
  'iu'
)
// a sentence that opens with "why": the cadence is the subject of the question, not a request
const SCHEDULE_WHY_RE = new RegExp(`^\\s*(?:why|por\\s+qu[eé]|por\\s+que)${R}`, 'iu')
// Watch / notify verbs ask for something recurring by themselves ("monitore o preço", "me avise quando", "notify me when").
const SCHEDULE_MONITOR_RE = new RegExp(
  `${L}(?:monitor(?:e|ar|ea|ear)|monitor\\s+(?:the|my|this|that|our|it|all)|acompanh(?:e|ar)|fique\\s+de\\s+olho|fica\\s+de\\s+olho|keep\\s+(?:an\\s+eye|track|watching|checking|me\\s+(?:posted|updated|informed))|track\\s+(?:the|my|this|that)|me\\s+avis(?:e|a|ar)|avise-?me|me\\s+notifi(?:que|car|ca)|notifique-?me|alert(?:e|a)-?me|me\\s+alerte|notify\\s+me|alert\\s+me|ping\\s+me|let\\s+me\\s+know\\s+(?:when|if)|tell\\s+me\\s+(?:when|if)|av[ií]same|notif[ií]came|dime\\s+cuando|h[aá]zme\\s+saber)${R}`,
  'iu'
)
// "just once": a one-off is never a recurring request, whatever else the sentence says
const SCHEDULE_ONE_OFF_RE = new RegExp(`${L}(?:s[oó]\\s+uma\\s+vez|apenas\\s+uma\\s+vez|uma\\s+[uú]nica\\s+vez|somente\\s+uma\\s+vez|just\\s+once|only\\s+once|one[- ]time|a\\s+single\\s+time|solo\\s+una\\s+vez|una\\s+sola\\s+vez|solamente\\s+una\\s+vez)${R}`, 'iu')
// Any cadence phrasing at all, with or without a verb: it opens the intent classifier's gate (shouldClassifyIntent) and makes the router wait for its schedule verdict.
const SCHEDULE_REPEAT_RE = new RegExp(`${L}(?:repita|repete|repetir|repeat|repite|recorrente|recurring|periodicamente|periodically|regularmente|peri[oó]dicamente)${R}`, 'iu')
export const hasScheduleSignal = (text: string) =>
  SCHEDULE_EXPLICIT_RE.test(text) || SCHEDULE_CADENCE_RE.test(text) || SCHEDULE_ADVERB_RE.test(text) || adjectiveCadence(text) || SCHEDULE_MONITOR_RE.test(text) || SCHEDULE_REPEAT_RE.test(text)
// The regex decision (sched-intent): LOOSE on purpose. An explicit request, a cadence with its unit, a watch/notify verb or a repeat word offers the tool; only a one-off ("just once") and a
// question about what a cadence word means do not. The classifier can ADD a yes but never vetoes one (see detectCapabilities).
export const wantsSchedule = (text: string) => {
  if (SCHEDULE_ONE_OFF_RE.test(text)) return false
  if (SCHEDULE_DEFINITIONAL_RE.test(text)) return false
  if (SCHEDULE_EXPLICIT_RE.test(text) || SCHEDULE_MONITOR_RE.test(text) || SCHEDULE_REPEAT_RE.test(text)) return true
  return (SCHEDULE_CADENCE_RE.test(text) || SCHEDULE_ADVERB_RE.test(text) || adjectiveCadence(text)) && !SCHEDULE_WHY_RE.test(text)
}
// A live-data ask (price, quote, news, weather, FX, crypto) in pt, en or es: it lets the web search register before its first availability probe has landed (webSearchForTurn).
const LIVE_DATA_RE = new RegExp(
  `${L}(?:pre[çc]os?|cota[çc][ãa]o|cota[çc][õo]es|precios?|cotizaci[oó]n|prices?|quotes?|stocks?|a[çc][ãa]o\\s+d[ao]|a[çc][õo]es|bolsa|ticker|bitcoin|btc|ethereum|cripto\\w*|crypto\\w*|d[oó]lar|c[aâ]mbio|exchange\\s+rate|selic|not[ií]cias?|noticias?|news|headlines|manchetes|clima|previs[ãa]o\\s+do\\s+tempo|weather|el\\s+tiempo|pron[oó]sticos?)${R}`,
  'iu'
)
// An explicit ask to look something up on the web ("busque na web", "search the web", "busca en internet", "google X"): the user named the tool, whatever the subject.
const WEB_ASK_RE = new RegExp(
  `${L}(?:(?:busc\\w*|busqu\\w*|pesquis\\w*|procur\\w*|consult\\w*|investig\\w*)\\s+(?:\\S+\\s+){0,3}?(?:na|en\\s+la|en|pela|pel[ao]|on\\s+the)?\\s*(?:web|internet|google|online|on-?line|l[ií]nea)|(?:search|look\\s*(?:up|for)?|find|check|browse)\\s+(?:\\S+\\s+){0,3}?(?:the\\s+)?(?:web|internet|online|google)|google\\s+(?:it|this|that|the|for)|pesquisa\\s+(?:na|em)\\s+(?:web|internet)|b[uú]squeda\\s+(?:en|web)\\s*(?:la\\s+)?(?:web|internet)?)${R}`,
  'iu'
)
// An explicit opt-out of looking things up ("não busque na web", "don't search", "sem pesquisar", "no busques", "sin buscar"). The Spanish `no` negates only ADJACENT to the verb (optionally
// "hace falta / necesitas / te"), so the Portuguese contraction in "pesquise no Google" is never a negator.
const NEGATED_SRC =
  `${L}(?:(?:n[ãa]o|nunca|sem|evite|dispensa|n[ãa]o\\s+precisa(?:\\s+de)?)\\s+(?:\\S+\\s+){0,2}?(?:busc|busqu|pesquis|procur|consult)\\w*|(?:don'?t|do\\s+not|never|without|avoid|no\\s+need\\s+to|not\\s+to)\\s+(?:\\S+\\s+){0,2}?(?:search|look(?:ing)?\\s*(?:up|for)?|brows|googl)\\w*|no\\s+(?:web\\s+)?search(?:es|ing)?|no\\s+(?:(?:hace\\s+falta|necesitas|te)\\s+)?(?:busqu|busc|investig|consult)\\w*|(?:nunca|sin|evita)\\s+(?:\\S+\\s+){0,2}?(?:busqu|busc|investig|consult)\\w*)${R}`
// A double negation is an ask ("não deixe de pesquisar", "don't forget to search", "no olvides buscar").
const PSEUDO_NEG_RE = new RegExp(`${L}(?:n[ãa]o\\s+(?:se\\s+)?(?:deixe|esque[çc]a)\\s+de|don'?t\\s+forget\\s+to|be\\s+sure\\s+to|no\\s+(?:te\\s+)?(?:olvides|dejes)(?:\\s+de)?)${R}`, 'giu')
const CLAUSE_SPLIT_RE = new RegExp(`[.;!?\\n]+|${L}(?:mas|porém|contudo|entretanto|todavia|só\\s+que|exceto|but|however|though|although|except|pero|sin\\s+embargo|aunque|excepto|salvo)${R}`, 'giu')
const WEB_OBJECT_RE = new RegExp(`^[\\s,:-]*(?:\\S+\\s+){0,3}?(?:web|internet|online|on-?line|google|l[ií]nea)${R}`, 'iu')
const MAX_LIVE_CHARS = 6000

// ADR-1 (design-intent-negation): negation is scoped to its clause, NegEx-style. An un-negated explicit ask wins over an opt-out aimed elsewhere ("busque X, mas não pesquise Y"); an opt-out with no
// ask vetoes the implied live-data words; a LATER opt-out that names the web wins over an earlier ask (a self-correction). Regex only, no classifier.
export const wantsLiveData = (text: string) => {
  const t = String(text || '').slice(0, MAX_LIVE_CHARS)
  const clauses = t.replace(PSEUDO_NEG_RE, ' ').split(CLAUSE_SPLIT_RE)
  let lastAsk = -1
  let anyOptOut = false
  let lastWebOptOut = -1
  clauses.forEach((clause, i) => {
    if (!clause) return
    const negs = [...clause.matchAll(new RegExp(NEGATED_SRC, 'giu'))]
    if (negs.length) {
      anyOptOut = true
      for (const m of negs) {
        const rest = clause.slice((m.index ?? 0) + m[0].length)
        if (!rest.trim() || WEB_OBJECT_RE.test(rest)) lastWebOptOut = i
      }
    }
    // the ask is looked for in what is left once the negated phrases are cut out
    if (WEB_ASK_RE.test(negs.length ? clause.replace(new RegExp(NEGATED_SRC, 'giu'), ' ') : clause)) lastAsk = i
  })
  if (lastAsk >= 0) return !(anyOptOut && lastWebOptOut > lastAsk)
  if (anyOptOut) return false
  return LIVE_DATA_RE.test(t)
}

// The one-line fallback rule of a live-data turn that HAS web search: Python in this app has no reliable internet, so a failed fetch there is not the end of the turn. Said only when
// the tool is offered and the user asked for live data, so a plain chat turn does not grow.
const WEB_FALLBACK: Record<string, string> = {
  pt: 'Busca na web: você TEM `web_search` (e `web_fetch`) neste turno. Para dados atuais (preços, cotações, notícias, clima), use `web_search` PRIMEIRO; o Python não tem acesso confiável à internet. Se uma ferramenta falhar ou der timeout, tente as outras ferramentas disponíveis (web_search, web_fetch, MCP) antes de desistir. NUNCA diga que não tem acesso à web enquanto `web_search` estiver disponível; se todas falharem, diga quais ferramentas tentou e o motivo, sem estimar o valor.',
  en: 'Web search: you HAVE `web_search` (and `web_fetch`) this turn. For current data (prices, quotes, news, weather), use `web_search` FIRST; Python has no reliable internet access. If a tool fails or times out, try the other available tools (web_search, web_fetch, MCP) before giving up. NEVER say you have no web access while `web_search` is available; if everything fails, say which tools you tried and why, without estimating the value.',
  es: 'Búsqueda web: TIENES `web_search` (y `web_fetch`) en este turno. Para datos actuales (precios, cotizaciones, noticias, clima), usa `web_search` PRIMERO; Python no tiene acceso confiable a internet. Si una herramienta falla o agota el tiempo, prueba las demás herramientas disponibles (web_search, web_fetch, MCP) antes de rendirte. NUNCA digas que no tienes acceso a la web mientras `web_search` esté disponible; si todo falla, di qué herramientas probaste y por qué, sin estimar el valor.',
}
export function webFallbackDirective({ hasWebSearch, liveData, lang = 'pt' }: { hasWebSearch: boolean; liveData: boolean; lang?: string }): string | null {
  if (!hasWebSearch || !liveData) return null
  return WEB_FALLBACK[lang] ?? WEB_FALLBACK.pt!
}
const CHART_INTENT_RE =
  /(?<![\p{L}])(?:gr[áa]fic[oa]s?|charts?|graphs?|plot(?:ar|s)?|visuali[sz]a[çc](?:[ãa]o|[õo]es)|visuali[sz]ations?|visuali[sz]aci[óo]n(?:es)?|diagramas?|histogramas?|histograms?|scatter|dispers[ãa]o|dispersi[óo]n|heatmaps?|mapas?\s+de\s+calor|treemaps?|sankey|waterfall|cascata|cascada|funil|funnel|embudo|gr[áa]ficos?\s+de\s+(?:barras|linhas|pizza)|pizza|donut|rosca|barras|kpis?)(?![\p{L}])/iu
export function detectCapabilities(userText: Json, history: Json, opts: Json = {}) {
  const text = String(userText || '')
  const cls = opts.classifier?.intents || null
  // the deck flow's follow-up turn arrives as "Perguntas respondidas: ..." (see
  // DECK_POLICY etapa 2) — keep deck on so generation gets the full policy
  const answeringDeckQuestions = /^\s*perguntas respondidas\s*:/i.test(text)
  // A .pptx attached WITH an adjust/deck intent → the "adjust presentation" skill.
  // A bare .pptx with no intent stays plain-text (handled upstream). When it does
  // fire, deck is implied (same generation/render pipeline, re-themed to the DS).
  const pptxAdjust =
    !!opts.hasPptxAttachment && (DECK_INTENT_RE.test(text) || ADJUST_INTENT_RE.test(text))
  // Per-type EXPLICIT intent in the CURRENT message. When the classifier ran, its
  // verdict is the source of truth for the narrative-ambiguous artifact types;
  // otherwise we fall back to the (proximity-tightened) regexes.
  const deckIntent = (cls ? cls.deck : DECK_INTENT_RE.test(text)) || answeringDeckQuestions || pptxAdjust
  const spreadsheetIntent = cls ? cls.spreadsheet : SPREADSHEET_INTENT_RE.test(text)
  // an attached image also warms image (the user likely wants to edit it, and
  // "deixe em p&b" carries no image-noun the regex would catch)
  const imageIntent = (cls ? cls.image : IMAGE_INTENT_RE.test(text)) || !!opts.hasImageAttachment
  const documentIntent = cls ? cls.document : DOC_INTENT_RE.test(text)

  // Sticky capabilities: a thread that already produced an artifact keeps that
  // capability warm so a FOLLOW-UP with no explicit noun ("deixe mais escuro",
  // "outra versão", "mais formal") still resolves against the right artifact.
  //
  // BUT stickiness must NOT bleed across artifact types: if the current turn
  // has an explicit intent for SOME OTHER type (e.g. "gere uma imagem" right
  // after a document was created), the unrelated sticky capabilities are
  // dropped — otherwise the model receives the document policy on an image turn
  // and "helpfully" emits a document nobody asked for (the exact bug). So a
  // capability turns on when: it's explicitly requested this turn, OR the thread
  // has that artifact AND the current turn makes no competing explicit request.
  const anyExplicitIntent = deckIntent || spreadsheetIntent || imageIntent || documentIntent
  const sticky = (myIntent: Json, types: Json) =>
    myIntent || (historyHasBlock(history, types) && (!anyExplicitIntent || myIntent))

  // the stored deck block is `deck-html` ('deck' is the retired semantic-tree type)
  const deck = sticky(deckIntent, ['deck', 'deck-html', 'deck-questions'])
  const spreadsheet = sticky(spreadsheetIntent, ['spreadsheet'])
  const image = sticky(imageIntent, ['image'])
  const document = sticky(documentIntent, ['document'])
  // Company-data tools (Genie One / Genie Spaces / UC / vector search) are for
  // answering with the user's OWN workspace data. On a turn whose whole point is
  // generating an artifact (deck/spreadsheet/document/image) and that shows no
  // sign of needing internal data, those tools are pure risk: the model reaches
  // for Genie One "just in case" (the reported bug — a spurious connectivity
  // probe before an institutional deck), adding latency and confusing the user.
  // Suppress them on such turns. A turn that DOES want data (possessive + data
  // noun, or a business-data noun) keeps them, even while making a deck — a
  // data-grounded deck is legitimate. A plain chat turn (no artifact intent)
  // always keeps them; the tool description handles the general-knowledge case.
  const dataIntent = cls ? cls.data : hasDataIntent(text)
  const artifactOnly = (deck || spreadsheet || image || document) && !dataIntent
  const suppressDataTools = artifactOnly
  // The chart guide (CHART_SKILL) is for turns that are about a chart or about data: a chart word (always honored, whoever read the sentence), a
  // data request, or a thread that already has a chart (a follow-up like "destaque o Sul" carries no chart word). A plain chat turn never loads it.
  const chart = CHART_INTENT_RE.test(text) || !!dataIntent || historyHasBlock(history, ['chart'])
  // a recurring task: this message asks for one, or the answer just before it was a proposal the user is now adjusting ("mude para às 9h")
  const lastBlocks = Array.isArray(history?.[history.length - 1]?.blocks) ? history[history.length - 1].blocks : []
  // sched-intent: LOOSE. The regex offers the tool on any recurring request; the classifier can add a yes (a phrasing the regex does not know) but never vetoes one; a short follow-up to a
  // recurring request ("sim, pode configurar", "quero toda hora cheia") keeps it on. The tool only stages a card: nothing is scheduled without the user's click.
  const prevUser = [...(Array.isArray(history) ? history : [])].reverse().find((m: Json) => m?.role === 'user')
  const followsRecurring = text.length < 200 && typeof prevUser?.content === 'string' && wantsSchedule(prevUser.content)
  const schedule = wantsSchedule(text) || cls?.schedule === true || followsRecurring || lastBlocks.some((b: Json) => b?.type === 'schedule-proposal')
  return { deck, spreadsheet, pptxAdjust, image, document, chart, schedule, suppressDataTools }
}

// The product's built-in capabilities, surfaced as read-only "system skills":
// they show up in the Skills tab (so every deployment ships them pre-listed,
// no seeding needed) and drive the ephemeral "skill active" badge when the
// router turns a capability on. These are NOT stored in the DB — their bodies
// live in code (DECK_POLICY/SPREADSHEET_POLICY/CHART_POLICY above); this is
// just their catalog metadata. The text here is pt-BR and is the FALLBACK: the
// client localizes it from its catalogs by `name` (skills.system.<name>.*). `chart` is not badged per-turn (CHART_POLICY, the
// core, is always injected; the guide loads on the `chart` capability): it is not an artifact, only deck/spreadsheet and the like are badged.
export const SYSTEM_SKILLS = [
  {
    name: 'deck-generation',
    title: 'Geração de apresentações',
    description:
      'Cria apresentações (decks de slides) a partir de um pedido, com design system e exportação .pptx.',
    cap: 'deck',
  },
  {
    name: 'spreadsheet-generation',
    title: 'Geração de planilhas',
    description:
      'Monta planilhas (.xlsx) com abas, tabelas, fórmulas e gráficos a partir de um pedido ou de dados da conversa.',
    cap: 'spreadsheet',
  },
  {
    name: 'chart-generation',
    title: 'Gráficos e destaques',
    description:
      'Escolhe o gráfico que melhor responde à pergunta e o ajusta (eixos, rótulos, destaque, anotações, mapas) para contar a história dos dados reais da conversa.',
    cap: 'chart',
    alwaysOn: true, // never badged: the capability gates the guide, not an artifact
  },
  {
    name: 'pptx-adjust',
    title: 'Ajuste de apresentação',
    description:
      'Reestrutura um .pptx anexado no design system selecionado, preservando o conteúdo e a intenção de cada slide.',
    cap: 'pptxAdjust',
  },
  {
    name: 'image-generation',
    title: 'Geração de imagens',
    description:
      'Gera imagens a partir de uma descrição (text-to-image) e as exibe inline na conversa.',
    cap: 'image',
  },
  {
    name: 'document-generation',
    title: 'Geração de documentos',
    description:
      'Escreve documentos de texto (relatórios, artigos, cartas) em markdown, com edição por IA e exportação DOCX/Markdown/PDF.',
    cap: 'document',
  },
]

// Maps the detectCapabilities() result to badge-shaped system skills for the
// turn — the deck/spreadsheet capabilities that were actually turned on. Used
// to emit the `skill_active` SSE event so built-in capabilities light up the
// same ephemeral badge as authored skills. Chart is excluded (always on → not
// a meaningful per-turn signal).
export function activeSystemSkills(caps: Json) {
  if (!caps) return []
  return SYSTEM_SKILLS.filter((s) => !s.alwaysOn && caps[s.cap]).map((s) => ({
    name: s.name,
    system: true, // the client shows its localized text for a system skill (N7-19)
    title: s.title,
    description: s.description,
  }))
}
