---
name: Classic
description: Calm dark, one blue accent, dashboard taste (the original look)
app: none
---

## Taste

- Full-bleed screens: a header bar (border-b px-6 py-4) over a scrolling content area (p-6).
- One spacing rhythm (gap-4, p-6, space-y-6); align to one grid.
- One accent: primary only for the main action; the rest outline, ghost or secondary.
- Hierarchy: one title (text-lg font-semibold tracking-tight) + a muted line; figures
  text-2xl font-semibold tabular-nums.
- Status colour sparingly: Badge variants, text-success / text-warning / text-destructive.
- Lucide icons at size-4 in muted colour, never emoji as icons.
- Charts from the kit in chart-1…5 colours; tables for records; no gradients or glow.
- Empty states: an icon, one line and one action, never a blank panel.

## Example

```tsx
import { Button, Card, CardHeader, CardTitle, CardDescription, CardContent, Badge, Input, Attach,
  ChartContainer, ChartTooltip, ChartTooltipContent, BarChart, Bar, XAxis, TrendingUp } from "ui";

const data = [{ day: "Mon", builds: 12 }, { day: "Tue", builds: 18 }, { day: "Wed", builds: 9 }];

export default function App() {
  return (
    <div className="flex h-full flex-col">
      <header className="flex shrink-0 items-center justify-between border-b px-6 py-4">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">CI this week</h1>
          <p className="text-sm text-muted-foreground">39 builds · 3 failed</p>
        </div>
        <Badge variant="secondary"><TrendingUp /> +14%</Badge>
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto p-6">
        <Card>
          <CardHeader><CardTitle>Builds per day</CardTitle><CardDescription>main branch</CardDescription></CardHeader>
          <CardContent>
            <ChartContainer config={{ builds: { label: "Builds", color: "var(--chart-1)" } }} className="h-48 w-full">
              <BarChart data={data}>
                <XAxis dataKey="day" tickLine={false} axisLine={false} />
                <ChartTooltip content={<ChartTooltipContent />} />
                <Bar dataKey="builds" fill="var(--color-builds)" radius={4} maxBarSize={48} />
              </BarChart>
            </ChartContainer>
          </CardContent>
        </Card>
      </main>
      <form className="flex shrink-0 gap-2 border-t px-6 py-3"
        onSubmit={(e) => { e.preventDefault(); submitForm(e.currentTarget, "reply", { pending: "Reading…" }); }}>
        <Input name="text" placeholder="Reply in your own words…" />
        <Attach />
        <Button type="submit">Send</Button>
      </form>
    </div>
  );
}
```
