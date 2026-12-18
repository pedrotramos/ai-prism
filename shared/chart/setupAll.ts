// The core and every family, registered up front: for the server and deck renderers (renderChartSvg is synchronous and runs in Node, where there is
// no chunk to wait for). The chat loads families on demand instead (families.ts).
import { echarts } from './setup.ts'
import './family/boxplot.ts'
import './family/heatmap.ts'
import './family/treemap.ts'
import './family/sankey.ts'
import './family/funnel.ts'
import './family/custom.ts'

export { echarts }
