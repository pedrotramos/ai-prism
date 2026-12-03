// AC5: the confidence card is part of the answer, so its label speaks the answer's language, not only the UI's.
// detectAnswerLocale scores a text against small pt/en/es stopword sets and falls back to the given locale when there is no clear winner.
import test from 'node:test'
import assert from 'node:assert/strict'
import { detectAnswerLocale, cardLocale } from './answerLocale.ts'
import { pt, en, es } from './locales/index.ts'

test('detects pt, en and es from a sentence of the answer', () => {
  assert.equal(detectAnswerLocale('Uma fonte indica 185 mil pontos e outra, de 19/11, indica 195 mil. Não consegui abrir a matéria original para confirmar qual é a mais recente.', 'en'), 'pt')
  assert.equal(detectAnswerLocale('One source says 185 thousand points and another one says 195 thousand. I could not open the original article to confirm which is the most recent.', 'pt'), 'en')
  assert.equal(detectAnswerLocale('Una fuente indica 185 mil puntos y otra indica 195 mil. No pude abrir la nota original para confirmar cuál es la más reciente.', 'en'), 'es')
})

test('no clear signal (numbers, names, empty): the fallback wins', () => {
  assert.equal(detectAnswerLocale('', 'es'), 'es')
  assert.equal(detectAnswerLocale('185 / 195', 'pt'), 'pt')
  assert.equal(detectAnswerLocale('Ibovespa', 'en'), 'en')
})

test('the card title reads "Confiança: baixa." in pt and "Confianza: baja." in es, "Confidence: low." in en', () => {
  const cat: Record<string, Record<string, string>> = { pt, en, es }
  const title = (l: string) => cat[l]!['message.unc.cardTitle']!.replace('{level}', cat[l]!['message.unc.levelLow']!).replace('{label}', 'Alvo')
  assert.equal(title('pt'), 'Confiança: baixa. Alvo')
  assert.equal(title('es'), 'Confianza: baja. Alvo')
  assert.equal(title('en'), 'Confidence: low. Alvo')
})

test('short or mixed card text: the answer text decides, so a pt answer never gets an English label', () => {
  const answer = 'O alvo do Itaú BBA para o Ibovespa aparece com valores diferentes em fontes diferentes, e eu não consegui abrir a matéria original.'
  // the card alone carries no stopword signal ("Confiança: baixa" + 3 words)
  assert.equal(detectAnswerLocale('Confiança: baixa. Fonte única indisponível', 'en'), 'en', 'the card alone cannot tell: it falls back')
  assert.equal(cardLocale(answer, 'Confiança: baixa', 'Fonte única indisponível', 'en'), 'pt', 'with the answer it is pt')
  assert.equal(cardLocale('The target appears with different values in different sources, and I could not open the original article.', 'Alvo baixo', 'Fonte única', 'pt'), 'en', 'an English answer wins over Portuguese card words')
  assert.equal(cardLocale('', 'Alvo', 'Fonte', 'es'), 'es', 'nothing to go by: the UI language')
})
