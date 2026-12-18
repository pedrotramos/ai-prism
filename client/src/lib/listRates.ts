// Pure helpers behind the "Buscar preços de lista" flow of the admin Models tab.
// The server returns suggestions (current vs gateway list price); nothing here
// writes: accepting a row goes through the tab's normal save path.

export interface RateSuggestion {
  id: string
  current: { in: number; out: number } | null
  list: { in: number; out: number }
  source: string
  changed: boolean
}

/** The rows whose price would change when the suggestion is accepted. */
export function rateDiffRows(suggestions: RateSuggestion[]): RateSuggestion[] {
  return suggestions.filter((s) => s.changed)
}

/** Text for the Add-model price inputs, or null when the gateway has no rate for the id. */
export function prefillFromRates(
  suggestions: RateSuggestion[],
  id: string
): { priceIn: string; priceOut: string } | null {
  const s = suggestions.find((x) => x.id === id)
  return s ? { priceIn: String(s.list.in), priceOut: String(s.list.out) } : null
}
