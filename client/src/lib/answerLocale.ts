// The language of a piece of the answer (pt | en | es), so a card that sits inside the answer, like the confidence block, speaks the
// answer's language even when the UI language differs. A tiny stopword score: no dependency, no network, deterministic. With no
// clear winner (numbers, names, a single word) it returns the fallback, normally the UI locale.
const WORDS: Record<'pt' | 'en' | 'es', string> = {
  pt: 'a o os as um uma de do da dos das em no na nos nas por para com sem que não nao é são foi ser mais como mas ou se ao aos pela pelo uma uns umas qual quais outra outro fontes fonte consegui original matéria isso essa esse está estão ainda também já',
  en: 'the a an of to in on for with without that not is are was be more as but or if at by from this these those which other another source sources could original article it its also still has have',
  es: 'el la los las un una de del en por para con sin que no es son fue ser más como pero o si al lo se cuál cuáles otra otro fuente fuentes pude original nota esto esta este está están aún también ya',
}
const SETS = Object.fromEntries(Object.entries(WORDS).map(([k, v]) => [k, new Set(v.split(' '))])) as Record<keyof typeof WORDS, Set<string>>
// words that exist in two of the languages say nothing about which one it is
const SHARED = new Set([...SETS.pt].filter((w) => SETS.es.has(w) || SETS.en.has(w)).concat([...SETS.en].filter((w) => SETS.es.has(w))))

export function detectAnswerLocale(text: string, fallback: string): string {
  const tokens = String(text || '')
    .toLowerCase()
    .match(/\p{L}+/gu)
  if (!tokens) return fallback
  const score = { pt: 0, en: 0, es: 0 }
  for (const w of tokens) {
    if (SHARED.has(w)) continue
    for (const k of ['pt', 'en', 'es'] as const) if (SETS[k].has(w)) score[k] += 1
  }
  const ranked = (Object.entries(score) as [keyof typeof score, number][]).sort((a, b) => b[1] - a[1])
  const [best, second] = [ranked[0]!, ranked[1]!]
  return best[1] >= 2 && best[1] > second[1] ? best[0] : fallback
}

/**
 * The language of a confidence card. The card's own text is short (a label and a one-line reason), so it often carries no stopword
 * signal; the answer it sits in is the better evidence. The answer text and the card text are scored together, with the UI language
 * as the fallback.
 */
export function cardLocale(answerText: string, label: string, reason: string, fallback: string): string {
  return detectAnswerLocale(`${answerText}\n${label}. ${reason}`, fallback)
}
