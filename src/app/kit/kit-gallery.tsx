"use client";

import * as React from "react";

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDescription,
  AlertTitle,
  Area,
  AreaChart,
  Attach,
  Avatar,
  AvatarFallback,
  Badge,
  Bar,
  BarChart,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  CartesianGrid,
  Cell,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  Checkbox,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
  Input,
  Label,
  Line,
  LineChart,
  Pie,
  PieChart,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Progress,
  RadioGroup,
  RadioGroupItem,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  Skeleton,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  XAxis,
  YAxis,
  type ChartConfig,
  // icons
  Activity,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Bell,
  Check,
  ChevronDown,
  Copy,
  Cpu,
  Download,
  FileCode,
  GitBranch,
  Info,
  Loader2,
  Moon,
  MoreHorizontal,
  Plus,
  Search,
  Settings,
  Sparkles,
  Terminal,
  Trash2,
  TrendingDown,
  TrendingUp,
  Zap,
} from "@/components/ui";

/* ------------------------------------------------------------------ data */

const SECTIONS = [
  ["tokens", "Tokens"],
  ["buttons", "Buttons & badges"],
  ["forms", "Forms"],
  ["cards", "Cards"],
  ["charts", "Charts"],
  ["data", "Table & tabs"],
  ["overlays", "Overlays"],
  ["feedback", "Feedback"],
  ["layout", "Disclosure & scroll"],
] as const;

const SURFACES = [
  ["background", "bg-background"],
  ["card", "bg-card"],
  ["popover", "bg-popover"],
  ["secondary", "bg-secondary"],
  ["muted", "bg-muted"],
  ["accent", "bg-accent"],
] as const;

const INTENTS = [
  ["primary", "bg-primary"],
  ["ring", "bg-ring"],
  ["destructive", "bg-destructive"],
  ["success", "bg-success"],
  ["warning", "bg-warning"],
] as const;

const CHART_SLOTS = ["bg-chart-1", "bg-chart-2", "bg-chart-3", "bg-chart-4", "bg-chart-5"];

const usage = [
  { day: "Mon", input: 182, output: 64 },
  { day: "Tue", input: 240, output: 91 },
  { day: "Wed", input: 210, output: 78 },
  { day: "Thu", input: 318, output: 126 },
  { day: "Fri", input: 296, output: 112 },
  { day: "Sat", input: 140, output: 52 },
  { day: "Sun", input: 168, output: 60 },
];

const latency = [
  { t: "00:00", p50: 420, p95: 1180 },
  { t: "04:00", p50: 390, p95: 1040 },
  { t: "08:00", p50: 510, p95: 1460 },
  { t: "12:00", p50: 560, p95: 1620 },
  { t: "16:00", p50: 480, p95: 1300 },
  { t: "20:00", p50: 440, p95: 1220 },
];

const toolMix = [
  { tool: "read", calls: 412, fill: "var(--color-read)" },
  { tool: "edit", calls: 228, fill: "var(--color-edit)" },
  { tool: "shell", calls: 164, fill: "var(--color-shell)" },
  { tool: "search", calls: 121, fill: "var(--color-search)" },
  { tool: "web", calls: 48, fill: "var(--color-web)" },
];

const usageConfig = {
  input: { label: "Input tokens (k)", color: "var(--chart-1)" },
  output: { label: "Output tokens (k)", color: "var(--chart-2)" },
} satisfies ChartConfig;

const latencyConfig = {
  p50: { label: "p50 ms", color: "var(--chart-1)" },
  p95: { label: "p95 ms", color: "var(--chart-3)" },
} satisfies ChartConfig;

const toolConfig = {
  calls: { label: "Calls" },
  read: { label: "Read", color: "var(--chart-1)" },
  edit: { label: "Edit", color: "var(--chart-2)" },
  shell: { label: "Shell", color: "var(--chart-3)" },
  search: { label: "Search", color: "var(--chart-4)" },
  web: { label: "Web", color: "var(--chart-5)" },
} satisfies ChartConfig;

const sessions = [
  { id: "a06b8b95", title: "Shared UI kit", model: "Opus", status: "running", tokens: "182k", cost: "$2.14" },
  { id: "7c1e09d2", title: "Session sidebar", model: "Opus", status: "done", tokens: "96k", cost: "$1.02" },
  { id: "e44f8a10", title: "Canvas run_js", model: "Sonnet", status: "done", tokens: "41k", cost: "$0.18" },
  { id: "19bd3c57", title: "Context drawer", model: "Opus", status: "failed", tokens: "12k", cost: "$0.09" },
  { id: "5f02aa6e", title: "Model picker", model: "Haiku", status: "done", tokens: "8k", cost: "$0.01" },
];

/* ------------------------------------------------------------- helpers */

function Section({ id, title, description, children }: {
  id: string;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-20 space-y-5">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </section>
  );
}

/** A labelled specimen tile: the component on a card surface. */
function Specimen({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={`rounded-lg border bg-card ${className ?? ""}`}>
      <div className="border-b px-4 py-2 text-xs font-medium text-muted-foreground">{label}</div>
      <div className="p-4">{children}</div>
    </div>
  );
}

function Swatch({ name, cls }: { name: string; cls: string }) {
  return (
    <div className="space-y-1.5">
      <div className={`h-12 rounded-md border ${cls}`} />
      <div className="font-mono text-xs text-muted-foreground">--{name}</div>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  if (status === "running")
    return (
      <Badge variant="outline" className="gap-1.5">
        <span className="size-1.5 animate-pulse rounded-full bg-primary" /> Running
      </Badge>
    );
  if (status === "failed")
    return (
      <Badge variant="outline" className="gap-1.5 text-destructive">
        <span className="size-1.5 rounded-full bg-destructive" /> Failed
      </Badge>
    );
  return (
    <Badge variant="outline" className="gap-1.5 text-muted-foreground">
      <span className="size-1.5 rounded-full bg-success" /> Done
    </Badge>
  );
}

function Stat({ label, value, delta, up, icon: Icon }: {
  label: string;
  value: string;
  delta: string;
  up: boolean;
  icon: React.ComponentType<{ className?: string }>;
}) {
  return (
    <Card className="gap-3 py-5">
      <CardHeader className="px-5">
        <CardDescription className="flex items-center gap-2">
          <Icon className="size-4" /> {label}
        </CardDescription>
        <CardTitle className="text-2xl font-semibold tabular-nums">{value}</CardTitle>
      </CardHeader>
      <CardContent className="px-5">
        <span className={`inline-flex items-center gap-1 text-xs ${up ? "text-success" : "text-destructive"}`}>
          {up ? <TrendingUp className="size-3.5" /> : <TrendingDown className="size-3.5" />}
          {delta} <span className="text-muted-foreground">vs last week</span>
        </span>
      </CardContent>
    </Card>
  );
}

/* --------------------------------------------------------------- page */

export function KitGallery() {
  const [progress, setProgress] = React.useState(64);
  const [notify, setNotify] = React.useState(true);
  const [showHidden, setShowHidden] = React.useState(false);

  return (
    <TooltipProvider delayDuration={200}>
      <div className="min-h-screen bg-background">
        {/* top bar */}
        <header className="sticky top-0 z-20 border-b bg-background/80 backdrop-blur">
          <div className="mx-auto flex h-14 max-w-6xl items-center gap-3 px-6">
            <div className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <Sparkles className="size-4" />
            </div>
            <span className="font-semibold tracking-tight">UI kit</span>
            <Badge variant="secondary">shadcn · Tailwind v4 · lucide · Recharts</Badge>
            <div className="ml-auto flex items-center gap-2">
              <div className="relative hidden md:block">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input placeholder="Search components…" className="h-8 w-56 pl-8" />
              </div>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" aria-label="Theme">
                    <Moon />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Dark only today; light is a token block away</TooltipContent>
              </Tooltip>
            </div>
          </div>
        </header>

        <div className="mx-auto grid max-w-6xl grid-cols-1 gap-10 px-6 py-10 lg:grid-cols-[180px_1fr]">
          {/* side nav */}
          <nav className="hidden lg:block">
            <div className="sticky top-24 space-y-1 text-sm">
              <div className="px-2 pb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">On this page</div>
              {SECTIONS.map(([id, label]) => (
                <a
                  key={id}
                  href={`#${id}`}
                  className="block rounded-md px-2 py-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  {label}
                </a>
              ))}
            </div>
          </nav>

          <main className="min-w-0 space-y-14">
            {/* hero */}
            <div className="space-y-3">
              <h1 className="text-3xl font-semibold tracking-tight">One kit for the app and the canvas</h1>
              <p className="max-w-2xl text-muted-foreground">
                Calm dark surfaces, one deep-blue accent, Inter. The app imports from{" "}
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">@/components/ui</code>; canvas pages import
                the same names from <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">&quot;ui&quot;</code>.
              </p>
            </div>

            {/* tokens */}
            <Section id="tokens" title="Tokens" description="Surfaces step up in lightness: page, card, popover. Color is reserved for meaning.">
              <div className="space-y-6">
                <div className="grid grid-cols-3 gap-4 sm:grid-cols-6">
                  {SURFACES.map(([n, c]) => <Swatch key={n} name={n} cls={c} />)}
                </div>
                <div className="grid grid-cols-3 gap-4 sm:grid-cols-6">
                  {INTENTS.map(([n, c]) => <Swatch key={n} name={n} cls={c} />)}
                </div>
                <div className="space-y-1.5">
                  <div className="flex h-8 overflow-hidden rounded-md border">
                    {CHART_SLOTS.map((c) => <div key={c} className={`flex-1 ${c}`} />)}
                  </div>
                  <div className="font-mono text-xs text-muted-foreground">--chart-1 … --chart-5 (fixed order, CVD-checked)</div>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Specimen label="Type scale (Inter)">
                    <div className="space-y-2">
                      <div className="text-3xl font-semibold tracking-tight">Display 30</div>
                      <div className="text-xl font-semibold tracking-tight">Heading 20</div>
                      <div className="text-sm">Body 14: the default for UI text.</div>
                      <div className="text-xs text-muted-foreground">Caption 12, muted</div>
                      <div className="font-mono text-xs">mono · npx vitest run</div>
                    </div>
                  </Specimen>
                  <Specimen label="Radius & elevation">
                    <div className="flex items-end gap-3">
                      {["rounded-sm", "rounded-md", "rounded-lg", "rounded-xl"].map((r) => (
                        <div key={r} className="space-y-1.5 text-center">
                          <div className={`size-14 border bg-secondary shadow-sm ${r}`} />
                          <div className="font-mono text-[10px] text-muted-foreground">{r.replace("rounded-", "")}</div>
                        </div>
                      ))}
                    </div>
                  </Specimen>
                </div>
              </div>
            </Section>

            {/* buttons */}
            <Section id="buttons" title="Buttons & badges" description="One primary action per view; everything else is secondary, outline or ghost.">
              <div className="grid gap-4 md:grid-cols-2">
                <Specimen label="Variants">
                  <div className="flex flex-wrap gap-2">
                    <Button>Primary</Button>
                    <Button variant="secondary">Secondary</Button>
                    <Button variant="outline">Outline</Button>
                    <Button variant="ghost">Ghost</Button>
                    <Button variant="destructive">Delete</Button>
                    <Button variant="link">Link</Button>
                  </div>
                </Specimen>
                <Specimen label="Sizes, icons, states">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button size="sm"><Plus /> New</Button>
                    <Button>Continue <ArrowRight /></Button>
                    <Button size="lg"><Zap /> Run agent</Button>
                    <Button disabled><Loader2 className="animate-spin" /> Working</Button>
                    <Button variant="outline" size="icon" aria-label="Copy"><Copy /></Button>
                    <Button variant="ghost" size="icon-sm" aria-label="Settings"><Settings /></Button>
                  </div>
                </Specimen>
                <Specimen label="Badges" className="md:col-span-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge>Default</Badge>
                    <Badge variant="secondary">Secondary</Badge>
                    <Badge variant="outline">Outline</Badge>
                    <Badge variant="destructive">Destructive</Badge>
                    <Badge variant="secondary"><GitBranch /> feat/ui-kit</Badge>
                    <Badge variant="outline" className="font-mono">claude-opus-5-5</Badge>
                    <StatusBadge status="running" />
                    <StatusBadge status="done" />
                    <StatusBadge status="failed" />
                  </div>
                </Specimen>
              </div>
            </Section>

            {/* forms */}
            <Section id="forms" title="Forms" description="Inputs sit on a faint fill; focus is a soft blue ring.">
              <div className="grid gap-4 md:grid-cols-2">
                <Specimen label="Text inputs">
                  <div className="space-y-4">
                    <div className="space-y-2">
                      <Label htmlFor="k-name">Project name</Label>
                      <Input id="k-name" placeholder="web-agent" />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="k-bad">Branch</Label>
                      <Input id="k-bad" defaultValue="main" aria-invalid />
                      <p className="text-xs text-destructive">Direct commits to main are not allowed.</p>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="k-msg">Instructions</Label>
                      <Textarea id="k-msg" placeholder="Describe what the agent should build…" />
                    </div>
                  </div>
                </Specimen>
                <Specimen label="Choices">
                  <div className="space-y-5">
                    <div className="space-y-2">
                      <Label>Model</Label>
                      <Select defaultValue="opus">
                        <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="opus">Opus 5.5</SelectItem>
                          <SelectItem value="sonnet">Sonnet 5.5</SelectItem>
                          <SelectItem value="haiku">Haiku 5.5</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-2.5">
                      <Label>Effort</Label>
                      <RadioGroup defaultValue="high" className="flex gap-4">
                        {["low", "medium", "high"].map((v) => (
                          <div key={v} className="flex items-center gap-2">
                            <RadioGroupItem value={v} id={`k-e-${v}`} />
                            <Label htmlFor={`k-e-${v}`} className="font-normal capitalize">{v}</Label>
                          </div>
                        ))}
                      </RadioGroup>
                    </div>
                    <Separator />
                    <div className="flex items-center justify-between">
                      <div>
                        <Label htmlFor="k-notify">Notifications</Label>
                        <p className="text-xs text-muted-foreground">Ping when an agent needs input</p>
                      </div>
                      <Switch id="k-notify" checked={notify} onCheckedChange={setNotify} />
                    </div>
                    <div className="flex items-center gap-2">
                      <Checkbox id="k-tests" defaultChecked />
                      <Label htmlFor="k-tests" className="font-normal">Run tests before opening the PR</Label>
                    </div>
                  </div>
                </Specimen>
                <Specimen label="Reply with files (Attach)" className="md:col-span-2">
                  <form className="flex items-center gap-2 pt-10" onSubmit={(e) => e.preventDefault()}>
                    <Input name="reply" placeholder="Reply, or paste / drop files here…" className="flex-1" />
                    <Attach />
                    <Button type="submit">Send</Button>
                  </form>
                </Specimen>
              </div>
            </Section>

            {/* cards */}
            <Section id="cards" title="Cards" description="Stat tiles and content cards on the card surface.">
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <Stat label="Sessions" value="128" delta="+12%" up icon={Activity} />
                <Stat label="Tokens" value="1.42M" delta="+8.4%" up icon={Cpu} />
                <Stat label="Spend" value="$18.40" delta="-3.1%" up={false} icon={Zap} />
                <Stat label="Files changed" value="342" delta="+27" up icon={FileCode} />
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                <Card>
                  <CardHeader>
                    <CardTitle>Open pull request</CardTitle>
                    <CardDescription>feat: shared shadcn/ui kit for app and canvas</CardDescription>
                    <CardAction><Badge variant="secondary">#24</Badge></CardAction>
                  </CardHeader>
                  <CardContent className="space-y-3 text-sm">
                    {["vitest", "tsc --noEmit", "next build"].map((g) => (
                      <div key={g} className="flex items-center gap-2">
                        <Check className="size-4 text-success" /> <span className="font-mono text-xs">{g}</span>
                      </div>
                    ))}
                  </CardContent>
                  <CardFooter className="gap-2">
                    <Button size="sm">Review <ArrowUpRight /></Button>
                    <Button size="sm" variant="ghost">Later</Button>
                  </CardFooter>
                </Card>
                <Card>
                  <CardHeader>
                    <CardTitle>Agent</CardTitle>
                    <CardDescription>Box agent · kit</CardDescription>
                  </CardHeader>
                  <CardContent className="flex items-center gap-3">
                    <Avatar className="size-10">
                      <AvatarFallback className="bg-primary/15 text-primary"><Terminal className="size-4" /></AvatarFallback>
                    </Avatar>
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex justify-between text-xs">
                        <span>Building the gallery</span>
                        <span className="text-muted-foreground tabular-nums">{progress}%</span>
                      </div>
                      <Progress value={progress} />
                    </div>
                  </CardContent>
                  <CardFooter className="gap-2">
                    <Button size="sm" variant="outline" onClick={() => setProgress((p) => Math.min(100, p + 12))}>Advance</Button>
                    <Button size="sm" variant="ghost" onClick={() => setProgress(0)}>Reset</Button>
                  </CardFooter>
                </Card>
              </div>
            </Section>

            {/* charts */}
            <Section id="charts" title="Charts" description="Recharts inside ChartContainer: themed grid, axes, tooltip and legend.">
              <div className="grid gap-4 lg:grid-cols-2">
                <Card>
                  <CardHeader>
                    <CardTitle>Token usage</CardTitle>
                    <CardDescription>Last 7 days, thousands</CardDescription>
                  </CardHeader>
                  <CardContent>
                    <ChartContainer config={usageConfig} className="h-56 w-full">
                      <BarChart data={usage} accessibilityLayer>
                        <CartesianGrid vertical={false} />
                        <XAxis dataKey="day" tickLine={false} axisLine={false} tickMargin={8} />
                        <ChartTooltip content={<ChartTooltipContent />} />
                        <ChartLegend content={<ChartLegendContent />} />
                        <Bar dataKey="input" fill="var(--color-input)" radius={[4, 4, 0, 0]} />
                        <Bar dataKey="output" fill="var(--color-output)" radius={[4, 4, 0, 0]} />
                      </BarChart>
                    </ChartContainer>
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader>
                    <CardTitle>Latency</CardTitle>
                    <CardDescription>First token, today</CardDescription>
                  </CardHeader>
                  <CardContent>
                    <ChartContainer config={latencyConfig} className="h-56 w-full">
                      <AreaChart data={latency} accessibilityLayer>
                        <defs>
                          <linearGradient id="k-p95" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stopColor="var(--color-p95)" stopOpacity={0.35} />
                            <stop offset="100%" stopColor="var(--color-p95)" stopOpacity={0} />
                          </linearGradient>
                          <linearGradient id="k-p50" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stopColor="var(--color-p50)" stopOpacity={0.4} />
                            <stop offset="100%" stopColor="var(--color-p50)" stopOpacity={0} />
                          </linearGradient>
                        </defs>
                        <CartesianGrid vertical={false} />
                        <XAxis dataKey="t" tickLine={false} axisLine={false} tickMargin={8} />
                        <YAxis tickLine={false} axisLine={false} width={40} />
                        <ChartTooltip content={<ChartTooltipContent indicator="line" />} />
                        <Area dataKey="p95" type="monotone" stroke="var(--color-p95)" fill="url(#k-p95)" strokeWidth={2} />
                        <Area dataKey="p50" type="monotone" stroke="var(--color-p50)" fill="url(#k-p50)" strokeWidth={2} />
                      </AreaChart>
                    </ChartContainer>
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader>
                    <CardTitle>Tool mix</CardTitle>
                    <CardDescription>Calls by tool, this week</CardDescription>
                  </CardHeader>
                  <CardContent>
                    <ChartContainer config={toolConfig} className="mx-auto h-56 w-full">
                      <PieChart>
                        <ChartTooltip content={<ChartTooltipContent nameKey="tool" hideLabel />} />
                        <Pie data={toolMix} dataKey="calls" nameKey="tool" innerRadius={52} outerRadius={84} strokeWidth={2} stroke="var(--card)">
                          {toolMix.map((d) => <Cell key={d.tool} fill={d.fill} />)}
                        </Pie>
                        <ChartLegend content={<ChartLegendContent nameKey="tool" />} />
                      </PieChart>
                    </ChartContainer>
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader>
                    <CardTitle>Input trend</CardTitle>
                    <CardDescription>Line chart, single series</CardDescription>
                  </CardHeader>
                  <CardContent>
                    <ChartContainer config={usageConfig} className="h-56 w-full">
                      <LineChart data={usage} accessibilityLayer margin={{ left: 12, right: 12 }}>
                        <CartesianGrid vertical={false} />
                        <XAxis dataKey="day" tickLine={false} axisLine={false} tickMargin={8} interval={0} />
                        <ChartTooltip content={<ChartTooltipContent />} />
                        <Line dataKey="input" type="monotone" stroke="var(--color-input)" strokeWidth={2} dot={false} />
                      </LineChart>
                    </ChartContainer>
                  </CardContent>
                </Card>
              </div>
            </Section>

            {/* data */}
            <Section id="data" title="Table & tabs" description="Dense data with quiet rules; tabs switch views in place.">
              <Tabs defaultValue="sessions">
                <TabsList>
                  <TabsTrigger value="sessions">Sessions</TabsTrigger>
                  <TabsTrigger value="loading">Loading</TabsTrigger>
                  <TabsTrigger value="empty">Empty</TabsTrigger>
                </TabsList>
                <TabsContent value="sessions">
                  <div className="rounded-lg border bg-card">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="pl-4">Session</TableHead>
                          <TableHead>Model</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead className="text-right">Tokens</TableHead>
                          <TableHead className="text-right">Cost</TableHead>
                          <TableHead className="w-10" />
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {sessions.map((s) => (
                          <TableRow key={s.id}>
                            <TableCell className="pl-4">
                              <div className="font-medium">{s.title}</div>
                              <div className="font-mono text-xs text-muted-foreground">{s.id}</div>
                            </TableCell>
                            <TableCell>{s.model}</TableCell>
                            <TableCell><StatusBadge status={s.status} /></TableCell>
                            <TableCell className="text-right tabular-nums">{s.tokens}</TableCell>
                            <TableCell className="text-right tabular-nums">{s.cost}</TableCell>
                            <TableCell>
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button variant="ghost" size="icon-sm" aria-label="Row actions"><MoreHorizontal /></Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  <DropdownMenuItem>Open</DropdownMenuItem>
                                  <DropdownMenuItem>Duplicate</DropdownMenuItem>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem variant="destructive"><Trash2 /> Delete</DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </TabsContent>
                <TabsContent value="loading">
                  <div className="space-y-3 rounded-lg border bg-card p-4">
                    {[0, 1, 2, 3].map((i) => (
                      <div key={i} className="flex items-center gap-3">
                        <Skeleton className="size-9 rounded-full" />
                        <div className="flex-1 space-y-2">
                          <Skeleton className="h-3.5 w-1/3" />
                          <Skeleton className="h-3 w-1/5" />
                        </div>
                        <Skeleton className="h-6 w-16" />
                      </div>
                    ))}
                  </div>
                </TabsContent>
                <TabsContent value="empty">
                  <div className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed bg-card/50 px-6 py-14 text-center">
                    <div className="flex size-10 items-center justify-center rounded-full bg-muted"><Terminal className="size-5 text-muted-foreground" /></div>
                    <div>
                      <div className="font-medium">No sessions yet</div>
                      <div className="text-sm text-muted-foreground">Start one to see it here.</div>
                    </div>
                    <Button size="sm"><Plus /> New session</Button>
                  </div>
                </TabsContent>
              </Tabs>
            </Section>

            {/* overlays */}
            <Section id="overlays" title="Overlays" description="Dialog, sheet, menu, popover and tooltip float on the popover surface.">
              <Specimen label="Triggers">
                <div className="flex flex-wrap items-center gap-2">
                  <Dialog>
                    <DialogTrigger asChild><Button variant="outline">Dialog</Button></DialogTrigger>
                    <DialogContent>
                      <DialogHeader>
                        <DialogTitle>Delete this session?</DialogTitle>
                        <DialogDescription>The transcript and its canvas are removed. This can&apos;t be undone.</DialogDescription>
                      </DialogHeader>
                      <DialogFooter>
                        <DialogClose asChild><Button variant="ghost">Cancel</Button></DialogClose>
                        <Button variant="destructive"><Trash2 /> Delete</Button>
                      </DialogFooter>
                    </DialogContent>
                  </Dialog>

                  <Sheet>
                    <SheetTrigger asChild><Button variant="outline">Sheet</Button></SheetTrigger>
                    <SheetContent>
                      <SheetHeader>
                        <SheetTitle>Context</SheetTitle>
                        <SheetDescription>What the model sees right now.</SheetDescription>
                      </SheetHeader>
                      <div className="space-y-4 px-4">
                        {[["System prompt", 18], ["Tools", 9], ["Messages", 52], ["Free", 21]].map(([k, v]) => (
                          <div key={k} className="space-y-1.5">
                            <div className="flex justify-between text-sm"><span>{k}</span><span className="text-muted-foreground tabular-nums">{v}%</span></div>
                            <Progress value={Number(v)} />
                          </div>
                        ))}
                      </div>
                      <SheetFooter><Button variant="outline"><Download /> Export</Button></SheetFooter>
                    </SheetContent>
                  </Sheet>

                  <DropdownMenu>
                    <DropdownMenuTrigger asChild><Button variant="outline">Menu <ChevronDown /></Button></DropdownMenuTrigger>
                    <DropdownMenuContent className="w-52">
                      <DropdownMenuLabel>Session</DropdownMenuLabel>
                      <DropdownMenuItem><Copy /> Copy id <DropdownMenuShortcut>⌘C</DropdownMenuShortcut></DropdownMenuItem>
                      <DropdownMenuItem><GitBranch /> Open worktree</DropdownMenuItem>
                      <DropdownMenuCheckboxItem checked={showHidden} onCheckedChange={setShowHidden}>Show hidden boxes</DropdownMenuCheckboxItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive"><Trash2 /> Delete</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>

                  <Popover>
                    <PopoverTrigger asChild><Button variant="outline"><Bell /> Popover</Button></PopoverTrigger>
                    <PopoverContent className="w-72 space-y-3">
                      <div className="text-sm font-medium">Notifications</div>
                      <div className="flex items-start gap-2 text-sm">
                        <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary" />
                        <span><span className="font-medium">kit</span> <span className="text-muted-foreground">is waiting for your answer</span></span>
                      </div>
                      <div className="flex items-start gap-2 text-sm">
                        <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-success" />
                        <span className="text-muted-foreground">Changes merged</span>
                      </div>
                    </PopoverContent>
                  </Popover>

                  <Tooltip>
                    <TooltipTrigger asChild><Button variant="ghost" size="icon" aria-label="Info"><Info /></Button></TooltipTrigger>
                    <TooltipContent>Tooltips are short, one line</TooltipContent>
                  </Tooltip>
                </div>
              </Specimen>
            </Section>

            {/* feedback */}
            <Section id="feedback" title="Feedback" description="Alerts, progress and placeholders.">
              <div className="grid gap-4 md:grid-cols-2">
                <Alert>
                  <Info />
                  <AlertTitle>Canvas saved</AlertTitle>
                  <AlertDescription>The page reloads in about 150 ms.</AlertDescription>
                </Alert>
                <Alert variant="destructive">
                  <AlertTriangle />
                  <AlertTitle>Save rejected</AlertTitle>
                  <AlertDescription>main.tsx: Unexpected token at line 12. The previous slide stays on screen.</AlertDescription>
                </Alert>
                <Specimen label="Progress">
                  <div className="space-y-4">
                    <Progress value={18} />
                    <Progress value={progress} />
                    <Progress value={100} />
                  </div>
                </Specimen>
                <Specimen label="Avatars & skeleton">
                  <div className="flex items-center gap-4">
                    <div className="flex -space-x-1.5">
                      {["MD", "OP", "SN", "HK"].map((i, n) => (
                        <Avatar key={i} className="ring-2 ring-card">
                          <AvatarFallback className={`text-xs ${n === 0 ? "bg-primary text-primary-foreground" : "bg-secondary"}`}>{i}</AvatarFallback>
                        </Avatar>
                      ))}
                    </div>
                    <div className="flex-1 space-y-2">
                      <Skeleton className="h-3.5 w-3/4" />
                      <Skeleton className="h-3.5 w-1/2" />
                    </div>
                  </div>
                </Specimen>
              </div>
            </Section>

            {/* layout */}
            <Section id="layout" title="Disclosure & scroll" description="Accordion for optional detail; ScrollArea for bounded lists.">
              <div className="grid gap-4 md:grid-cols-2">
                <Specimen label="Accordion">
                  <Accordion type="single" collapsible defaultValue="a">
                    <AccordionItem value="a">
                      <AccordionTrigger>Why one kit?</AccordionTrigger>
                      <AccordionContent className="text-muted-foreground">
                        The app chrome and agent canvases look like one product, and agents reuse the same components the app does.
                      </AccordionContent>
                    </AccordionItem>
                    <AccordionItem value="b">
                      <AccordionTrigger>How do canvases load it?</AccordionTrigger>
                      <AccordionContent className="text-muted-foreground">
                        main.tsx is compiled server-side; <code className="font-mono text-xs">&quot;ui&quot;</code> resolves to
                        window.UIKit. Charts and icons load only when imported.
                      </AccordionContent>
                    </AccordionItem>
                    <AccordionItem value="c">
                      <AccordionTrigger>Light theme?</AccordionTrigger>
                      <AccordionContent className="text-muted-foreground">Add a .light token block in theme.css. Nothing else changes.</AccordionContent>
                    </AccordionItem>
                  </Accordion>
                </Specimen>
                <Specimen label="ScrollArea">
                  <ScrollArea className="h-48 rounded-md border">
                    <div className="p-1">
                      {Array.from({ length: 24 }, (_, i) => (
                        <div key={i} className="flex items-center gap-2 rounded px-3 py-1.5 font-mono text-xs hover:bg-accent">
                          <span className="w-6 text-right text-muted-foreground">{i + 1}</span>
                          <span className="w-10 text-muted-foreground">{["Read", "Edit", "Grep", "Write"][i % 4]}</span>
                          <span className="truncate">src/components/ui/{["button", "card", "chart", "tabs"][i % 4]}.tsx</span>
                        </div>
                      ))}
                    </div>
                  </ScrollArea>
                </Specimen>
              </div>
            </Section>

            <footer className="border-t pt-6 text-xs text-muted-foreground">
              src/app/kit · dev only · the visual reference for the app restyle and canvas pages
            </footer>
          </main>
        </div>
      </div>
    </TooltipProvider>
  );
}
