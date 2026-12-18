// Pure helpers behind the admin Models table and the Design system tabs.
// Everything here derives from data the API already returns: no new server
// field, no sample data.

export type PriceSource = 'negotiated' | 'list' | 'none'

interface PriceFields {
  priceIn?: number | null
  priceOut?: number | null
  inferredPriceIn?: number | null
  inferredPriceOut?: number | null
}

/**
 * Where a model's price comes from. A typed override is the organisation's own
 * (negotiated) price; otherwise the curated list price that ships with the app;
 * otherwise nothing is known (an image model, or an endpoint without a price).
 */
export function priceSourceOf(ep: PriceFields): PriceSource {
  if (ep.priceIn != null || ep.priceOut != null) return 'negotiated'
  if (ep.inferredPriceIn != null || ep.inferredPriceOut != null) return 'list'
  return 'none'
}

// chartColorsOf / isHex live in shared/dsChartColors.ts (the deck chart theme reads them too); re-exported for the existing importers.
export { chartColorsOf, isHex } from '../../../shared/dsChartColors.ts'
