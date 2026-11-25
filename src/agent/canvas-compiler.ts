/**
 * Agent Layer: Canvas Compiler (server-side, runs on every canvas save).
 *
 *   compileCanvasTsx(code)  main.tsx → plain JS (esbuild transform, ~ms).
 *     - `import { Button } from "ui"` (also "@/components/ui", "lucide-react",
 *       "recharts") reads window.UIKit; "react" / "react-dom" read
 *       window.React / window.ReactDOM. Any other import is a compile error.
 *     - names are checked against the kit manifest
 *       (public/canvas/vendor/ui-kit-manifest.json, built by
 *       `npm run build:canvas-kit`): an unknown name is a compile error, and
 *       the result lists the on-demand bundles the code needs ("charts",
 *       "icons") so the iframe loads them only then.
 *     - the root component is the default export, else `App`.
 *     - errors come back as `main.tsx:LINE:COL: message` (+ the source line).
 *
 *   compileCanvasCss(sources)  Tailwind v4 utilities for every class used in
 *     the agent's files, resolved against the kit theme (src/styles/theme.css)
 *     → appended into the `utilities` layer of /canvas/vendor/ui-kit.css.
 *
 * Both are synchronous (the watcher and bootstrap paths are sync). Tailwind's
 * compiler is created asynchronously ONCE (warmCanvasCompiler, awaited by
 * src/instrumentation.ts at server start) and reused; its build() is sync.
 * Tailwind's build() accumulates candidates, so after each use a fresh
 * compiler is prepared in the background for the next save.
 */

import fs from "fs";
import path from "path";
import { transformSync, type Message } from "esbuild";
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";

// ------------------------------------------------------------------ manifest

export type KitChunk = "charts" | "icons";

interface KitManifest {
  core: Set<string>;
  charts: Set<string>;
  icons: Set<string>;
}

const MANIFEST_PATH = path.join(process.cwd(), "public", "canvas", "vendor", "ui-kit-manifest.json");

let manifestCache: KitManifest | null = null;

function manifest(): KitManifest {
  if (!manifestCache) {
    const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8")) as Record<string, string[]>;
    manifestCache = { core: new Set(raw.core), charts: new Set(raw.charts), icons: new Set(raw.icons) };
  }
  return manifestCache;
}

/** Module specifiers a canvas may import, → the global they read. */
const KIT_MODULES = new Set(["ui", "@/components/ui", "lucide-react", "recharts"]);
const REACT_MODULES = new Set(["react", "react-dom", "react-dom/client"]);
export const ALLOWED_IMPORTS = [...KIT_MODULES, ...REACT_MODULES];

/** Recharts names the kit renames (they clash with kit components). */
const RECHARTS_RENAMES: Record<string, string> = {
  Tooltip: "RechartsTooltip",
  Legend: "RechartsLegend",
  Label: "RechartsLabel",
};

// ----------------------------------------------------------------------- tsx

export type TsxCompileResult =
  | { ok: true; js: string; chunks: KitChunk[] }
  | { ok: false; error: string };

function formatEsbuildMessage(file: string, m: Message): string {
  const loc = m.location;
  if (!loc) return `${file}: ${m.text}`;
  const pointer = loc.lineText ? `\n  ${loc.line} | ${loc.lineText}` : "";
  return `${file}:${loc.line}:${loc.column + 1}: ${m.text}${pointer}`;
}

/** 1-based line of the first occurrence of `needle` in `code` (for import errors). */
function lineOf(code: string, needle: string): string {
  const i = code.indexOf(needle);
  return i < 0 ? "" : `:${code.slice(0, i).split("\n").length}`;
}

const ROOT_COMPONENT = /\bexport\s+default\b|\b(?:function|class|const|let|var)\s+App\b/;

/**
 * main.tsx → a CommonJS-shaped function body for the iframe runtime:
 * `module`, `exports` and `require` are supplied by public/canvas/runtime.js.
 */
export function compileCanvasTsx(code: string, file = "main.tsx"): TsxCompileResult {
  let out: string;
  try {
    // The runtime renders the default export, else `App` (exported or not).
    const source = `${code}\n;export const __canvasApp = typeof App !== "undefined" ? App : undefined;\n`;
    out = transformSync(source, {
      loader: "tsx",
      format: "cjs",
      jsx: "transform",
      jsxFactory: "React.createElement",
      jsxFragment: "React.Fragment",
      target: "es2022",
      sourcefile: file,
      logLevel: "silent",
    }).code;
  } catch (err) {
    const errors = (err as { errors?: Message[] }).errors;
    if (errors && errors.length) {
      return { ok: false, error: errors.slice(0, 3).map((m) => formatEsbuildMessage(file, m)).join("\n") };
    }
    return { ok: false, error: `${file}: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (!ROOT_COMPONENT.test(code)) {
    return { ok: false, error: `${file}: no root component — add \`export default function App() { … }\`` };
  }

  // esbuild prints every import as `var <id> = [__toESM(]require("<module>")[)];`
  const bindings = new Map<string, string>(); // local id → module
  for (const m of out.matchAll(/\bvar\s+([A-Za-z_$][\w$]*)\s*=\s*(?:__toESM\()?require\("([^"]+)"\)/g)) {
    bindings.set(m[1], m[2]);
  }
  for (const mod of new Set(bindings.values())) {
    if (!KIT_MODULES.has(mod) && !REACT_MODULES.has(mod)) {
      return {
        ok: false,
        error: `${file}${lineOf(code, mod)}: cannot import "${mod}" — the canvas provides only ${ALLOWED_IMPORTS.map((s) => `"${s}"`).join(", ")} (load data with fetch("data.json"))`,
      };
    }
  }

  const kit = manifest();
  const chunks = new Set<KitChunk>();
  const unknown: string[] = [];
  for (const [id, mod] of bindings) {
    if (!KIT_MODULES.has(mod)) continue;
    const escaped = id.replace(/\$/g, "\\$");
    out = out.replace(new RegExp(`\\b${escaped}\\.([A-Za-z_$][\\w$]*)`, "g"), (whole, name: string) => {
      if (name === "default") return whole;
      let target = name;
      if (mod === "recharts" && RECHARTS_RENAMES[name]) target = RECHARTS_RENAMES[name];
      // Kit components win name clashes in window.UIKit; from lucide-react
      // the name means the icon, which the kit also exports as `<Name>Icon`.
      if (mod === "lucide-react" && (kit.core.has(name) || kit.charts.has(name)) && kit.icons.has(`${name}Icon`)) {
        target = `${name}Icon`;
      }
      if (kit.charts.has(target)) chunks.add("charts");
      else if (!kit.core.has(target)) {
        if (kit.icons.has(target)) chunks.add("icons");
        else if (!unknown.includes(name)) unknown.push(name);
      }
      return `${id}.${target}`;
    });
  }
  if (unknown.length) {
    return {
      ok: false,
      error: unknown
        .map((n) => `${file}${lineOf(code, n)}: "${n}" is not exported by the kit (see the component catalog; icons are lucide names)`)
        .join("\n"),
    };
  }
  return { ok: true, js: out, chunks: [...chunks].sort() };
}

// ----------------------------------------------------------------------- css

type TailwindCompiler = { build(candidates: string[]): string };

const THEME_CSS = path.join(process.cwd(), "src", "styles", "theme.css");

/** Utilities + used theme variables only: preflight/base/tokens ship in ui-kit.css. */
function tailwindInput(): string {
  return `@layer theme, base, components, utilities;
@import "tailwindcss/theme.css" layer(theme);
@import "tailwindcss/utilities.css" layer(utilities);
@import "tw-animate-css" reference;
@import ${JSON.stringify(THEME_CSS.split(path.sep).join("/"))} reference;
`;
}

const globalForCompiler = globalThis as unknown as {
  __canvasTw?: { current: TailwindCompiler | null; fresh: boolean; pending: Promise<void> | null };
};
const tw = (globalForCompiler.__canvasTw ??= { current: null, fresh: false, pending: null });

async function createTailwindCompiler(): Promise<TailwindCompiler> {
  return compile(tailwindInput(), { base: process.cwd(), onDependency: () => {} });
}

/** Prepares a fresh Tailwind compiler (idempotent). Awaited at server start. */
export function warmCanvasCompiler(): Promise<void> {
  if (tw.current && tw.fresh) return Promise.resolve();
  if (!tw.pending) {
    tw.pending = createTailwindCompiler()
      .then((c) => {
        tw.current = c;
        tw.fresh = true;
      })
      .finally(() => {
        tw.pending = null;
      });
  }
  return tw.pending;
}

/** Tailwind candidates (class names) in the agent's files. */
function scanCandidates(sources: { content: string; extension: string }[]): string[] {
  return new Scanner({}).scanFiles(sources);
}

export type CssCompileResult = { ok: true; css: string } | { ok: false; error: string };

/**
 * Tailwind CSS for every class in `sources` (sync). Fails only if the
 * compiler is not warmed yet (warmCanvasCompiler runs at server start).
 */
export function compileCanvasCss(sources: { content: string; extension: string }[]): CssCompileResult {
  const compiler = tw.current;
  if (!compiler) {
    void warmCanvasCompiler();
    return { ok: false, error: "the canvas style compiler is still starting — save again in a moment" };
  }
  try {
    const css = compiler.build(scanCandidates(sources));
    tw.fresh = false;
    void warmCanvasCompiler(); // next save gets a compiler without these candidates
    return { ok: true, css };
  } catch (err) {
    return { ok: false, error: `Tailwind: ${err instanceof Error ? err.message : String(err)}` };
  }
}
