import { describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { compileCanvasCss, compileCanvasTsx } from "@/agent/canvas-compiler";
import { buildCanvasEntryTree } from "@/agent/canvas-watcher";
import { sessionCanvasRoot } from "@/agent/canvas-files";
import { builtinThemesDir, resolveTheme } from "@/agent/themes";

/** Runs compiled output the way public/canvas/runtime.js does. */
function run(js: string, globals: { UIKit: Record<string, unknown>; React?: unknown }) {
  const React = globals.React ?? { createElement: () => null, Fragment: "frag" };
  const requireFn = (name: string) => (name === "react" ? React : globals.UIKit);
  const mod = { exports: {} as Record<string, unknown> };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function("module", "exports", "require", "React", js)(mod, mod.exports, requireFn, React);
  return mod.exports;
}

describe("compileCanvasTsx", () => {
  it("compiles TSX and maps kit imports to window.UIKit", () => {
    const r = compileCanvasTsx(`
      import { Button, Card } from "ui";
      import type { ChartConfig } from "ui";
      export default function App() { return <Card><Button variant="outline">Go</Button></Card>; }
    `);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.chunks).toEqual([]);
    expect(r.js).not.toMatch(/<Card|import /);
    const calls: unknown[] = [];
    const React = { createElement: (t: unknown) => (calls.push(t), t), Fragment: "f" };
    const exp = run(r.js, { UIKit: { Button: "BTN", Card: "CARD" }, React });
    expect(typeof exp.default).toBe("function");
    (exp.default as () => unknown)();
    expect(calls).toEqual(["BTN", "CARD"]);
  });

  it("accepts the shadcn path, lucide-react and recharts specifiers", () => {
    const r = compileCanvasTsx(`
      import { Badge } from "@/components/ui";
      import { ArrowRight, Table } from "lucide-react";
      import { Tooltip, Line } from "recharts";
      export default function App() { return [Badge, ArrowRight, Table, Tooltip, Line]; }
    `);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // lucide's Table is the icon (kit Table wins the bare name); recharts'
    // Tooltip is the kit's RechartsTooltip.
    expect(r.js).toContain(".TableIcon");
    expect(r.js).toContain(".RechartsTooltip");
    expect(r.chunks).toEqual(["charts", "icons"]);
  });

  it("loads the charts bundle only for chart names, icons only for icon names", () => {
    const charts = compileCanvasTsx(`import { ChartContainer, BarChart, Bar } from "ui"; export default function App() { return [ChartContainer, BarChart, Bar]; }`);
    expect(charts.ok && charts.chunks).toEqual(["charts"]);
    const icons = compileCanvasTsx(`import { Rocket, Button } from "ui"; export default function App() { return [Rocket, Button]; }`);
    expect(icons.ok && icons.chunks).toEqual(["icons"]);
    // kit components win clashes: Table from "ui" is the component → core only
    const table = compileCanvasTsx(`import { Table, Badge } from "ui"; export default function App() { return [Table, Badge]; }`);
    expect(table.ok && table.chunks).toEqual([]);
  });

  it("namespace imports are mapped and checked too", () => {
    const r = compileCanvasTsx(`import * as UI from "ui"; export default function App() { return <UI.Card><UI.Rocket/></UI.Card>; }`);
    expect(r.ok && r.chunks).toEqual(["icons"]);
  });

  it("React imports and implicit hooks", () => {
    const r = compileCanvasTsx(`
      import React, { useState } from "react";
      export default function App() { const [n] = useState(1); return <>{n}</>; }
    `);
    expect(r.ok).toBe(true);
  });

  it("renders App when there is no default export", () => {
    const r = compileCanvasTsx(`function App() { return null; }`);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const exp = run(r.js, { UIKit: {} });
    expect(typeof exp.__canvasApp).toBe("function");
    expect(exp.default).toBeUndefined();
  });

  it("rejects a file without a root component", () => {
    const r = compileCanvasTsx(`function Widget() { return null; }`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/export default function App/);
  });

  it("reports syntax errors with file:line:col and the source line", () => {
    const r = compileCanvasTsx(`export default function App() {\n  return <div>oops</span>;\n}`);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/^main\.tsx:2:\d+: /);
    expect(r.error).toContain("return <div>oops</span>;");
  });

  it("rejects unknown kit names and foreign modules", () => {
    const bad = compileCanvasTsx(`import { Buton } from "ui";\nexport default function App() { return <Buton/>; }`);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatch(/main\.tsx:1: "Buton" is not exported by the kit/);
    const foreign = compileCanvasTsx(`import x from "lodash";\nexport default function App() { return x; }`);
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) expect(foreign.error).toMatch(/cannot import "lodash"/);
  });
});

describe("compileCanvasCss", () => {
  it("generates utilities on the kit theme tokens, nothing else", () => {
    const r = compileCanvasCss([
      { content: `<div className="bg-background text-muted-foreground p-6 hover:bg-primary/90 text-chart-1">`, extension: "tsx" },
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.css).toContain(".bg-background");
    expect(r.css).toContain("var(--background)");
    expect(r.css).toContain("var(--muted-foreground)");
    expect(r.css).toContain("var(--chart-1)");
    expect(r.css).toContain("@layer utilities");
    // tokens/preflight ship in ui-kit.css, not per canvas
    expect(r.css).not.toContain("--background: oklch");
    expect(r.css).not.toContain("@font-face");
  });
});

describe("buildCanvasEntryTree (compile on save)", () => {
  function workspace(files: Record<string, string>) {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-compile-"));
    const dir = path.join(sessionCanvasRoot(ws, "s1"), "main");
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
    return ws;
  }

  it("tsx entry → compiled JS, chunks and kitCss on the node", () => {
    const ws = workspace({
      "main.tsx": `import { Card, LineChart } from "ui";\nexport default function App() { return <Card className="gap-7"><LineChart /></Card>; }`,
    });
    const r = buildCanvasEntryTree(ws, "s1", "main", 1);
    expect(r.ok).toBe(true);
    if (!r.ok || r.tree.root.kind !== "tsx") return;
    expect(r.tree.root.compiled).toContain("require(\"ui\")");
    expect(r.tree.root.chunks).toEqual(["charts"]);
    expect(r.tree.root.kitCss).toContain(".gap-7");
  });

  it("a tsx compile error rejects the save with the compiler message", () => {
    const ws = workspace({ "main.tsx": `export default function App() { return <div>; }` });
    const r = buildCanvasEntryTree(ws, "s1", "main", 1);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/^main\.tsx:1:\d+: /);
  });

  it("html entry: classes in the entry AND sibling scripts get utilities", () => {
    const ws = workspace({
      "main.html": `<div class="grid-cols-5">x</div><script src="app.js"></script>`,
      "app.js": `el.className = "text-warning ring-4";`,
    });
    const r = buildCanvasEntryTree(ws, "s1", "main", 1);
    expect(r.ok).toBe(true);
    if (!r.ok || r.tree.root.kind !== "html") return;
    expect(r.tree.root.kitCss).toContain(".grid-cols-5");
    expect(r.tree.root.kitCss).toContain(".text-warning");
    expect(r.tree.root.kitCss).toContain(".ring-4");
  });
});

describe("built-in theme examples", () => {
  it("each built-in theme's example main.tsx compiles against the kit", () => {
    for (const id of ["classic", "studio", "midnight"]) {
      const theme = resolveTheme(id, { builtin: builtinThemesDir(), user: "" });
      const example = theme.example?.match(/```tsx\n([\s\S]*?)```/)?.[1] ?? "";
      expect(example, id).toContain("export default function App");
      const r = compileCanvasTsx(example);
      expect(r.ok ? "ok" : r.error, id).toBe("ok");
    }
    const classic = resolveTheme("classic", { builtin: builtinThemesDir(), user: "" });
    const r = compileCanvasTsx(classic.example!.match(/```tsx\n([\s\S]*?)```/)![1]);
    expect(r.ok ? r.chunks : r.error).toEqual(["charts", "icons"]);
  });
});