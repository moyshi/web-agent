/**
 * Shared UI kit — the public API. The app imports it as `@/components/ui`;
 * canvas TSX imports it as `import { Button, Card, ArrowRight, LineChart } from "ui"`.
 *
 * Three parts, three canvas bundles (`npm run build:canvas-kit`), all merged
 * into one `window.UIKit` global:
 *   ./kit-core    components + cn   → public/canvas/vendor/ui-kit.js         (always)
 *   ./kit-charts  charts + Recharts → public/canvas/vendor/ui-kit-charts.js  (on demand)
 *   lucide-react  every icon        → public/canvas/vendor/ui-kit-icons.js   (on demand)
 *
 * Name clash rule: kit components and chart exports win over lucide icons.
 * Where an icon shares a name (`Table`, `Sheet`, `Badge`, `PieChart`,
 * `BarChart`, `Radar`, …) the name is the component; the icon stays available
 * as `…Icon` / `Lucide…` (`TableIcon`, `PieChartIcon`). The explicit list
 * below settles those names for TypeScript; the bundles apply the same rule
 * at load time.
 */

export * from "./kit-core";
export * from "./kit-charts";
export * from "lucide-react";

export { Badge, Sheet, Table } from "./kit-core";
export { AreaChart, BarChart, Brush, Funnel, LineChart, PieChart, Radar, ScatterChart } from "./kit-charts";
