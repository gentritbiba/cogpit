/** The `cogpit/charts` kit module: themed SVG charts on d3 scales, included only in views that import it. */
import { AreaChart, BarChart, Legend, LineChart, ScatterChart } from "./cartesian"
import { PieChart } from "./pie"
import { SankeyChart } from "./sankey"

export const modules = {
  "cogpit/charts": { LineChart, AreaChart, BarChart, ScatterChart, PieChart, SankeyChart, Legend },
}
