/**
 * Kit charts: the themed shadcn chart parts + the Recharts building blocks.
 * Built alone into public/canvas/vendor/ui-kit-charts.js (loaded only by
 * canvases that import a chart name). Public API is ./index.ts.
 *
 * Recharts' own `Tooltip`/`Legend`/`Label` are renamed to
 * `RechartsTooltip`/`RechartsLegend`/`RechartsLabel` so they don't shadow the
 * kit's Tooltip and Label (use `ChartTooltip` / `ChartLegend` with the themed
 * content components).
 */

export {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
  ChartStyle,
  type ChartConfig,
} from "./chart";

export {
  ResponsiveContainer,
  LineChart,
  Line,
  AreaChart,
  Area,
  BarChart,
  Bar,
  ComposedChart,
  PieChart,
  Pie,
  Cell,
  RadarChart,
  Radar,
  PolarGrid,
  PolarAngleAxis,
  PolarRadiusAxis,
  RadialBarChart,
  RadialBar,
  ScatterChart,
  Scatter,
  FunnelChart,
  Funnel,
  Treemap,
  XAxis,
  YAxis,
  ZAxis,
  CartesianGrid,
  ReferenceLine,
  ReferenceArea,
  ReferenceDot,
  Brush,
  LabelList,
  Sector,
  Rectangle,
  Tooltip as RechartsTooltip,
  Legend as RechartsLegend,
  Label as RechartsLabel,
} from "recharts";
