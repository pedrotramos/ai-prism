// The map block's own strings (pt, en, es). They live in the lazy map chunk instead of the UI catalogs because every catalog is in the entry bundle,
// which must not grow for a block most chats never show. The same rule as the catalogs applies: the three languages carry the same keys
// (mapStrings.test.ts). `{n}`, `{name}` and `{value}` are filled by the caller.
export interface MapStringSet {
  regionsOne: string
  regionsMany: string
  unmatchedOne: string
  unmatchedMany: string
  unmatchedPointOne: string
  unmatchedPointMany: string
  tip: string
  noValue: string
  /** the type name in the text alternative */
  typeChoropleth: string
  typePointmap: string
}

export const MAP_STRINGS: Record<'pt' | 'en' | 'es', MapStringSet> = {
  pt: {
    regionsOne: '1 região',
    regionsMany: '{n} regiões',
    unmatchedOne: '1 região não pôde ser colocada no mapa.',
    unmatchedMany: '{n} regiões não puderam ser colocadas no mapa.',
    unmatchedPointOne: '1 ponto está fora do mapa.',
    unmatchedPointMany: '{n} pontos estão fora do mapa.',
    tip: '{name}: {value}',
    noValue: 'sem dados',
    typeChoropleth: 'Mapa',
    typePointmap: 'Mapa de pontos',
  },
  en: {
    regionsOne: '1 region',
    regionsMany: '{n} regions',
    unmatchedOne: '1 region could not be placed on the map.',
    unmatchedMany: '{n} regions could not be placed on the map.',
    unmatchedPointOne: '1 point is outside the map.',
    unmatchedPointMany: '{n} points are outside the map.',
    tip: '{name}: {value}',
    noValue: 'no data',
    typeChoropleth: 'Map',
    typePointmap: 'Point map',
  },
  es: {
    regionsOne: '1 región',
    regionsMany: '{n} regiones',
    unmatchedOne: '1 región no pudo ubicarse en el mapa.',
    unmatchedMany: '{n} regiones no pudieron ubicarse en el mapa.',
    unmatchedPointOne: '1 punto queda fuera del mapa.',
    unmatchedPointMany: '{n} puntos quedan fuera del mapa.',
    tip: '{name}: {value}',
    noValue: 'sin datos',
    typeChoropleth: 'Mapa',
    typePointmap: 'Mapa de puntos',
  },
}

export function mapStrings(locale: string): MapStringSet {
  const l = locale.slice(0, 2).toLowerCase()
  return l === 'pt' ? MAP_STRINGS.pt : l === 'es' ? MAP_STRINGS.es : MAP_STRINGS.en
}
