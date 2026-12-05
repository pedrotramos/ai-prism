// Fixtures shared by the chart renderer tests (compileECharts, svg, describe): one valid spec per non-map type, plus the hostile-text fixture.
// Not imported by production code. Every fixture is checked against validateChartSpec by compileECharts.test.ts, so none of them drifts away from
// what the server lets through.
import type { ChartSpec, ChartType } from '../chartSpec.ts'

const REGIONS = ['North America', 'EMEA', 'LATAM', 'APAC']
const pts = (values: Array<number | null>, labels: string[] = REGIONS) => labels.map((label, i) => ({ label, value: values[i] ?? null }))

export const HOSTILE = '<img src=x onerror=alert(1)>'

export const FIXTURES: Record<Exclude<ChartType, 'choropleth' | 'pointmap'>, ChartSpec> = {
  bar: { v: 2, type: 'bar', data: { series: [{ name: 'Q2', data: pts([41.2, 27.9, 12.4, 18.1]) }, { name: 'Q3', data: pts([41.5, 30.6, 15, 17]) }] }, format: { title: 'EMEA grew fastest' } },
  line: { v: 2, type: 'line', data: { series: [{ name: 'Revenue', data: pts([10, 12, 15, 14, 18], ['Jan', 'Feb', 'Mar', 'Apr', 'May']) }] } },
  area: { v: 2, type: 'area', data: { series: [{ name: 'A', data: pts([3, 4, 5], ['x', 'y', 'z']) }, { name: 'B', data: pts([1, 2, 2], ['x', 'y', 'z']) }] }, format: { stack: 'stacked' } },
  combo: {
    v: 2,
    type: 'combo',
    data: { series: [{ name: 'Revenue', data: pts([100, 120, 90], ['Q1', 'Q2', 'Q3']) }, { name: 'Margin %', data: pts([12, 15, 11], ['Q1', 'Q2', 'Q3']) }] },
    format: { series: [{ name: 'Revenue', mark: 'bar', axis: 'y' }, { name: 'Margin %', mark: 'line', axis: 'y2' }] },
  },
  scatter: { v: 2, type: 'scatter', data: { points: [{ x: 1, y: 2, group: 'A' }, { x: 2, y: 3, group: 'A' }, { x: 3, y: 5, group: 'B' }] } },
  bubble: { v: 2, type: 'bubble', data: { points: [{ x: 1, y: 2, size: 10, label: 'a' }, { x: 2, y: 3, size: 40, label: 'b' }, { x: 3, y: 5, size: 90, label: 'c' }] } },
  histogram: { v: 2, type: 'histogram', data: { distributions: [{ name: 'Latency', values: [1, 2, 2, 3, 3, 3, 4, 4, 5, 9] }] }, format: { bins: 5 } },
  box: { v: 2, type: 'box', data: { distributions: [{ name: 'A', values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 40] }, { name: 'B', values: [2, 3, 4, 5, 6] }] } },
  heatmap: { v: 2, type: 'heatmap', data: { series: [{ name: 'Loja', data: pts([120, 80, 300], ['Sul', 'Norte', 'Sudeste']) }, { name: 'Online', data: pts([90, null, 410], ['Sul', 'Norte', 'Sudeste']) }] } },
  treemap: { v: 2, type: 'treemap', data: { items: [{ label: 'Hardware', value: 0 }, { label: 'Laptops', value: 50, parent: 'Hardware' }, { label: 'Phones', value: 30, parent: 'Hardware' }, { label: 'Services', value: 20 }] } },
  waterfall: {
    v: 2,
    type: 'waterfall',
    data: { series: [{ name: 'Bridge', data: pts([100, 20, -35, 0, 15, 0], ['Start', 'Price', 'Churn', 'Mid', 'Upsell', 'End']) }] },
    format: { totals: ['Start', 'Mid', 'End'] },
  },
  funnel: { v: 2, type: 'funnel', data: { series: [{ name: 'Funnel', data: pts([1000, 600, 300, 90], ['Visits', 'Signups', 'Trials', 'Paid']) }] } },
  sankey: {
    v: 2,
    type: 'sankey',
    data: { nodes: [{ id: 'a', label: 'Budget' }, { id: 'b', label: 'Ops' }, { id: 'c', label: 'R&D' }], links: [{ from: 'a', to: 'b', value: 6 }, { from: 'a', to: 'c', value: 4 }] },
  },
  pie: { v: 2, type: 'pie', data: { series: [{ name: 'Share', data: pts([50, 30, 20], ['A', 'B', 'C']) }] } },
  donut: { v: 2, type: 'donut', data: { series: [{ name: 'Share', data: pts([50, 30, 20], ['A', 'B', 'C']) }] } },
  kpi: { v: 2, type: 'kpi', data: { kpi: { value: 1250000, label: 'Revenue', previous: 1000000, target: 1500000, spark: [1, 2, 3, 2, 4] } } },
  bullet: { v: 2, type: 'bullet', data: { bullets: [{ label: 'Sales', value: 70, target: 80, ranges: [50, 75, 100] }, { label: 'Margin', value: 30, target: 25, ranges: [20, 40, 60] }] } },
  slope: { v: 2, type: 'slope', data: { series: [{ name: 'North', data: pts([10, 14], ['2024', '2025']) }, { name: 'South', data: pts([12, 9], ['2024', '2025']) }] } },
  dumbbell: { v: 2, type: 'dumbbell', data: { series: [{ name: 'Before', data: pts([10, 20, 30], ['a', 'b', 'c']) }, { name: 'After', data: pts([14, 18, 40], ['a', 'b', 'c']) }] } },
}

export const RENDERABLE_TYPES = Object.keys(FIXTURES) as Array<keyof typeof FIXTURES>

/** A bar chart whose every model-authored string is hostile markup. */
export const XSS_SPEC: ChartSpec = {
  v: 2,
  type: 'bar',
  data: { series: [{ name: HOSTILE, data: [{ label: HOSTILE, value: 3 }, { label: '<b>x</b>', value: 5 }] }, { name: '<script>alert(2)</script>', data: [{ label: HOSTILE, value: 1 }, { label: '<b>x</b>', value: 2 }] }] },
  format: { title: HOSTILE, subtitle: HOSTILE, annotations: [{ kind: 'note', at: { series: HOSTILE, label: HOSTILE }, text: HOSTILE }, { kind: 'line', axis: 'y', value: 2, label: HOSTILE }] },
}
