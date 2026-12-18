// The Databricks symbol as inline path data (no fetch, no external file, no raw HTML injection).
// The fill follows the resolved theme: brand red in light, white in dark.

/** Where the "Powered by" credit points, in the expanded sidebar and in the collapsed rail. */
export const POWERED_BY_URL = 'https://www.databricks.com/product/artificial-intelligence/unity-gateway'

const SYMBOL_PATH =
  'M199.327 41.4022V49.5726L189.756 54.6217L120.377 18.2687L27.2897 67.4624L120.377 116.456L231.156 58.376L239.222 62.6692V115.901L120.377 178.553L19.1384 125.16V150.512L120.377 203.902L231.411 145.478L239.222 149.446V203.348L120.377 266L1.77856 203.504V193.562L9.54799 189.501L120.377 247.729L221.862 194.447V168.782L120.377 222.171L1.77856 159.522V105.618L9.11113 101.818L120.377 160.283L221.862 106.688V81.3433L120.377 134.624L1.77856 72.2843V62.6513L120.377 0L199.327 41.4022Z'

export default function DatabricksMark({ theme, height = 18 }: { theme: 'light' | 'dark'; height?: number }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 241 266"
      height={height}
      width={(height * 241) / 266}
      className="shrink-0"
    >
      <path d={SYMBOL_PATH} fill={theme === 'dark' ? '#FFFFFF' : '#FF3621'} />
    </svg>
  )
}
