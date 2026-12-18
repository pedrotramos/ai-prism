// The ECharts core, registered once: the series and components most charts need (bar, line, scatter, pie, grid, tooltip, legend, dataZoom, marks,
// aria, title, graphic) and the SVG renderer. The rest are families (families.ts), loaded on demand so no chunk passes 250 KB gzip. The SVG
// renderer is used everywhere (crisp text, a PNG export that serialises the SVG, server-side rendering with no DOM). The toolbox (dataView) and
// registerMap are deliberately NOT registered: ECharts issue #21626 (tooltip and dataView XSS).
import * as echarts from 'echarts/core'
import { BarChart, LineChart, PieChart, ScatterChart } from 'echarts/charts'
import { AriaComponent, DataZoomComponent, GraphicComponent, GridComponent, LegendComponent, MarkAreaComponent, MarkLineComponent, MarkPointComponent, TitleComponent, TooltipComponent } from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'

echarts.use([
  BarChart, LineChart, ScatterChart, PieChart,
  GridComponent, TooltipComponent, LegendComponent, DataZoomComponent, MarkLineComponent, MarkAreaComponent, MarkPointComponent,
  AriaComponent, TitleComponent, GraphicComponent, SVGRenderer,
])

export { echarts }
