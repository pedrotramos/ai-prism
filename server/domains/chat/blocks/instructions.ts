import { DECK_OUTLINE_POLICY } from '../../../deckHtmlPolicy.ts'
import { describeCandidates } from '../analysis.ts'
import { type Json } from './types.ts'
import { CHART_POLICY, CHART_SKILL, DECK_POLICY, DOCUMENT_POLICY, IMAGE_POLICY, NO_CANDIDATES_INSTRUCTION, SPREADSHEET_POLICY } from './chartPolicy.ts'
import { templateHint } from './templateHints.ts'

export function buildBlocksInstruction(candidates: Json, template: Json, caps: Json, { hasWebSearch = false } = {}) {
  // default to all-on so any caller that doesn't pass caps keeps the original
  // (always-include-everything) behavior — the gating is strictly opt-in.
  const c = caps || { deck: true, spreadsheet: true, chart: true }
  let out
  if (!candidates?.length) {
    out = CHART_POLICY + NO_CANDIDATES_INSTRUCTION
  } else {
    out =
      CHART_POLICY +
      '\nVocê tem acesso a dados reais pré-calculados para visualização. Quando algum deles ' +
      'ilustrar bem um trecho da sua resposta, insira o bloco logo APÓS o parágrafo relacionado ' +
      '(não junte todos no final da mensagem — cada um deve ficar próximo do trecho que comenta), ' +
      'em sua própria linha, neste formato:\n' +
      '```prism-block\n{"type":"chart","v":2,"spec":{"type":"bar","data":{"ref":"candidate_1"},"format":{"title":"a conclusão em uma frase"}}}\n```\n' +
      'Se você tiver dados reais desta conversa que NÃO estão na lista de candidatos abaixo (ex.: ' +
      'resultado de uma tool), use o modo de dados em linha descrito acima' +
      ' — nunca invente um "ref" para um candidato inexistente.\n' +
      'Para destacar um achado importante (sem gráfico), use:\n' +
      '```prism-block\n{"type":"insight","title":"...","body":"..."}\n```\n' +
      'Regras: "ref" apenas com os IDs abaixo (nunca invente dados de gráfico); no máximo 12 blocos ' +
      'no total — se o usuário pediu um relatório com várias seções/métricas, é esperado usar um ' +
      'bloco por seção, não apenas 1 ou 2; posicione cada um imediatamente após o trecho de texto ' +
      'que ele ilustra; omita blocos se nenhum candidato for realmente útil para aquele trecho.' +
      '\n\nCandidatos disponíveis:\n' +
      candidatesText(candidates)
  }

  // the full chart reference: only on a chart or data turn (the capability), or when the turn has chartable candidates
  if ((c.chart || candidates?.length)) out += CHART_SKILL

  // heavy, capability-specific policies — included only when the turn is
  // plausibly about that capability. Order preserved from the original
  // (DECK, then SPREADSHEET, then the deck templateHint) for byte-stability
  // when both are on, which also keeps the prompt-cache prefix stable.
  if (c.deck) {
    // Decks are generated in two phases (opção 1 — por slide). DECK_POLICY carries
    // Etapa 1 (the shared deck-questions flow + "when to enter deck mode") and the
    // editorial quality bar; DECK_OUTLINE_POLICY carries the Etapa 2 FORMAT: the
    // model emits a compact `deck-outline` (a plan), and the server then
    // materializes each slide into flowing <section> HTML in its own call
    // (deckHtmlGenerate.js). The heavy DS style contract is NOT injected here
    // anymore — it goes into each per-slide materialization prompt instead, which
    // also keeps this chat turn's prompt lighter.
    out += DECK_POLICY
    out += DECK_OUTLINE_POLICY
  }
  if (c.spreadsheet) out += SPREADSHEET_POLICY
  if (c.image) out += IMAGE_POLICY
  if (c.document) out += DOCUMENT_POLICY
  // Grounding: a deck or document with wrong figures loses all credibility no
  // matter how polished. When one of those is in play, reinforce that any
  // current/factual number must come from web_search (when available) and carry
  // its source — appended after the policies so it's the freshest instruction.
  if (c.deck || c.document) out += groundingDirective(hasWebSearch)
  if (c.deck) out += templateHint(template)
  return out
}

// Reinforces grounding for the artifacts where a wrong number is most damaging
// (deck/document). The instruction is TOOL-AWARE: it names `web_search` only
// when the turn's decision registered that tool (`hasWebSearch`, the same
// decision object that feeds buildToolDefs — server/domains/web/webSearch). Naming a tool
// that is not there makes the model emit a call to it, which breaks the turn
// (observed). Without the tool the directive stays neutral, byte-identical to
// the pre-W2-11a text: confirm with whatever search tool the turn offers, else
// mark the figure as an estimate.
export function groundingDirective(hasWebSearch = false) {
  const header = '\n\n=== DADOS REAIS E FONTES (apresentações e documentos) ===\n'
  const preamble =
    'Este artefato precisa ser factualmente correto. Para QUALQUER número, estatística, cotação, ' +
    'data ou fato que dependa do mundo real atual (ex.: taxas, índices, resultados, market share, ' +
    'notícias recentes), NÃO estime de memória sem sinalizar. '
  const markAsEstimate =
    'Se você não tiver como confirmar um número, diga explicitamente que é uma estimativa/ordem de ' +
    'grandeza em vez de apresentá-lo como fato — nunca invente precisão que você não tem.'
  if (hasWebSearch) {
    return (
      header +
      preamble +
      'Use `web_search` para localizar fontes e `web_fetch` para ler e confirmar o conteúdo da página original. ' +
      'Cite a fonte e a data ao lado do dado (nota de rodapé, legenda de gráfico ou entre parênteses no texto). ' +
      markAsEstimate
    )
  }
  return (
    header +
    preamble +
    'Se esta conversa tiver alguma ferramenta de busca ou navegação na web disponível (por exemplo, ' +
    'uma conexão MCP externa de busca), use-a para localizar e confirmar as fontes e cite a fonte e a ' +
    'data ao lado do dado (nota de rodapé, legenda de gráfico ou entre parênteses no texto). ' +
    markAsEstimate
  )
}

// Descriptors, not chart forms: what the data is (server/domains/chat/analysis.ts describeCandidates). The model reads them and picks the type.
function candidatesText(candidates: Json) {
  return describeCandidates(candidates)
}

// Appended to a tool result's model-facing content (never the chip shown to
// the user) right after a Genie call returns query data — tells the model
// these new candidate ids exist so a prism-block referencing them actually
// resolves, without re-sending the whole chart policy on every round.
export function buildNewCandidatesHint(newCandidates: Json) {
  if (!newCandidates?.length) return ''
  return (
    '\n\n[Novos candidatos de gráfico disponíveis a partir deste resultado — se forem úteis, ' +
    'use o bloco ```prism-block já descrito, com um destes IDs em "ref":]\n' +
    candidatesText(newCandidates)
  )
}
