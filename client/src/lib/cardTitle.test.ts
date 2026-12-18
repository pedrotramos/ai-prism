// AC5: the confidence card title reads "Confidence: low." in en, "Confiança: baixa." in pt and "Confianza: baja." in es: the label
// follows the UI language (like the marker popover), and the pt/es titles carry the same colon as en.
import test from 'node:test'
import assert from 'node:assert/strict'
import { pt, en, es } from './locales/index.ts'

test('the card title per UI language', () => {
  const cat: Record<string, Record<string, string>> = { pt, en, es }
  const title = (l: string) => cat[l]!['message.unc.cardTitle']!.replace('{level}', cat[l]!['message.unc.levelLow']!).replace('{label}', 'Alvo')
  assert.equal(title('pt'), 'Confiança: baixa. Alvo')
  assert.equal(title('es'), 'Confianza: baja. Alvo')
  assert.equal(title('en'), 'Confidence: low. Alvo')
})
