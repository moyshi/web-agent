import { existsSync, readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

import { cn } from "@/lib/utils";
import * as UI from "@/components/ui";

describe("cn", () => {
  it("joins conditional classes", () => {
    expect(cn("a", false && "b", undefined, null, { c: true, d: false }, ["e"])).toBe("a c e");
  });

  it("lets later Tailwind classes win conflicts", () => {
    expect(cn("px-2 py-1 bg-primary", "px-4", "bg-card")).toBe("py-1 px-4 bg-card");
    expect(cn("text-sm text-muted-foreground", "text-foreground")).toBe("text-sm text-foreground");
  });
});

describe("ui kit entry (src/components/ui/index.ts)", () => {
  const components = [
    "Button", "Card", "CardHeader", "CardTitle", "CardDescription", "CardContent", "CardFooter",
    "Badge", "Input", "Textarea", "Select", "SelectTrigger", "SelectContent", "SelectItem", "SelectValue",
    "Tabs", "TabsList", "TabsTrigger", "TabsContent", "Table", "TableHeader", "TableBody", "TableRow",
    "TableHead", "TableCell", "Dialog", "DialogTrigger", "DialogContent", "DialogTitle", "Sheet",
    "SheetTrigger", "SheetContent", "DropdownMenu", "DropdownMenuTrigger", "DropdownMenuContent",
    "DropdownMenuItem", "Tooltip", "TooltipTrigger", "TooltipContent", "ScrollArea", "Separator",
    "Switch", "Checkbox", "RadioGroup", "RadioGroupItem", "Label", "Progress", "Skeleton", "Avatar",
    "AvatarFallback", "Alert", "AlertTitle", "AlertDescription", "Accordion", "AccordionItem",
    "AccordionTrigger", "AccordionContent", "Popover", "PopoverTrigger", "PopoverContent",
    "ChartContainer", "ChartTooltip", "ChartTooltipContent", "ChartLegend", "ChartLegendContent",
  ];

  it.each(components)("exports %s", (name) => {
    expect((UI as Record<string, unknown>)[name]).toBeDefined();
  });

  it("exports cn and the cva variant helpers", () => {
    expect(UI.cn).toBe(cn);
    expect(typeof UI.buttonVariants({ variant: "outline" })).toBe("string");
    expect(typeof UI.badgeVariants()).toBe("string");
  });

  it("exports Recharts building blocks", () => {
    for (const name of ["ResponsiveContainer", "LineChart", "Line", "BarChart", "Bar", "AreaChart", "Area",
      "PieChart", "Pie", "Cell", "XAxis", "YAxis", "CartesianGrid", "RechartsTooltip", "RechartsLegend"]) {
      expect((UI as Record<string, unknown>)[name], name).toBeDefined();
    }
  });

  it("exports every lucide icon, components win name clashes", async () => {
    const lucide = await import("lucide-react");
    expect(UI.ArrowRight).toBe(lucide.ArrowRight);
    expect(UI.Loader2).toBe(lucide.Loader2);
    // `Table` / `Sheet` / `Badge` are kit components; the icons keep their …Icon alias.
    expect(UI.Table).not.toBe(lucide.Table);
    expect(UI.TableIcon).toBe(lucide.TableIcon);
    expect(UI.Badge).not.toBe(lucide.Badge);
    const iconCount = Object.keys(lucide).filter((k) => k.endsWith("Icon")).length;
    expect(iconCount).toBeGreaterThan(1000);
  });
});

describe("bundle seams (kit-core / kit-charts / lucide)", () => {
  it("index re-exports exactly core + charts + icons", async () => {
    const core = await import("@/components/ui/kit-core");
    const charts = await import("@/components/ui/kit-charts");
    const lucide = await import("lucide-react");
    // Drop CJS-interop keys ("default", "module.exports") the test runner adds.
    const named = (keys: string[]) => new Set(keys.filter((k) => k !== "default" && k !== "module.exports"));
    const parts = named([...Object.keys(core), ...Object.keys(charts), ...Object.keys(lucide)]);
    expect(named(Object.keys(UI))).toEqual(parts);
  });

  it("core and charts don't overlap, and both win clashes with lucide", async () => {
    const core = await import("@/components/ui/kit-core");
    const charts = await import("@/components/ui/kit-charts");
    expect(Object.keys(core).filter((k) => k in charts)).toEqual([]);
    for (const [name, value] of [...Object.entries(core), ...Object.entries(charts)]) {
      expect((UI as Record<string, unknown>)[name], name).toBe(value);
    }
    expect(UI.PieChart).toBe(charts.PieChart);
  });
});

describe("canvas kit build output", () => {
  const vendor = path.resolve(__dirname, "../public/canvas/vendor");
  const css = path.join(vendor, "ui-kit.css");
  const parts = [
    ["ui-kit.js", "window.UIKit=Object.assign(window.UIKit||{},__uiKitPart)"],
    ["ui-kit-charts.js", "window.UIKit=Object.assign(window.UIKit||{},__uiKitPart)"],
    // Icons never overwrite kit names already on window.UIKit.
    ["ui-kit-icons.js", "window.UIKit=Object.assign({},__uiKitPart,window.UIKit||{})"],
  ] as const;

  it.each(parts)("%s merges into window.UIKit and keeps React external", (file, merge) => {
    const js = path.join(vendor, file);
    if (!existsSync(js)) return; // not built in this checkout
    const code = readFileSync(js, "utf8");
    expect(code).toContain(merge);
    expect(code).toContain("window.React");
    // React itself must not be bundled.
    expect(code).not.toContain("react.production");
    expect(code).not.toContain("__SECRET_INTERNALS");
  });

  it("the core bundle carries no lucide icon set or Recharts", () => {
    const js = path.join(vendor, "ui-kit.js");
    if (!existsSync(js)) return;
    const code = readFileSync(js, "utf8");
    expect(code).not.toContain("recharts");
    expect(code.length).toBeLessThan(400 * 1024);
  });

  it.runIf(existsSync(css))("ui-kit.css carries the theme tokens and kit utilities", () => {
    const sheet = readFileSync(css, "utf8");
    for (const token of ["--background:", "--primary:", "--ring:", "--radius:", "--chart-1:"]) {
      expect(sheet).toContain(token);
    }
    expect(sheet).toContain(".bg-primary");
    expect(sheet).toContain("Inter Variable");
  });
});
