// The address of a chart block in a chat message: `c:<messageId>:<n>`, n = its index among the message's chart blocks (design-charts §R.5, update_chart).
// The message id exists only once the row is inserted, so the stamp is applied by insertOwnedMessage on the row it just wrote. Pure.
type Block = Record<string, unknown>

/** The blocks with `chartId` on every chart block; the same array when there is none (so the caller knows nothing changed). The input is never mutated. */
export function stampChartIds<T extends Block>(blocks: readonly T[], messageId: unknown): readonly T[] {
  if (!blocks.some((b) => b?.type === 'chart')) return blocks
  let n = 0
  return blocks.map((b) => (b?.type === 'chart' ? { ...b, chartId: `c:${String(messageId)}:${n++}` } : b))
}
