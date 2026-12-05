// The ECharts modules the chart types need, registered once. Tree-shaken: only the series and components compileECharts emits. The SVG renderer is
// used everywhere (crisp text, a PNG export that serialises the SVG, and server-side rendering with no DOM). The toolbox (dataView) and
// registerMap are deliberately NOT registered: ECharts issue #21626 (tooltip and dataView XSS).
import * as echarts from 'echarts/core'
import { BarChart, BoxplotChart, CustomChart, FunnelChart, HeatmapChart, LineChart, PieChart, SankeyChart, ScatterChart, TreemapChart } from 'echarts/charts'
import { AriaComponent, DataZoomComponent, GraphicComponent, GridComponent, LegendComponent, MarkAreaComponent, MarkLineComponent, MarkPointComponent, TitleComponent, TooltipComponent, VisualMapComponent } from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'

echarts.use([
  BarChart, LineChart, ScatterChart, PieChart, BoxplotChart, HeatmapChart, TreemapChart, SankeyChart, FunnelChart, CustomChart,
  GridComponent, TooltipComponent, LegendComponent, DataZoomComponent, MarkLineComponent, MarkAreaComponent, MarkPointComponent, VisualMapComponent,
  AriaComponent, TitleComponent, GraphicComponent, SVGRenderer,
])

export { echarts }
