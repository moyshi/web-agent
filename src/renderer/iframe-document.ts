/**
 * Pure srcdoc builder for canvas iframes.
 *
 * The canvas is a single `html` or `tsx` node rendered through a srcdoc
 * iframe. This module is the ONLY place that composes that document:
 *
 *   - both modes load the shared kit stylesheet /canvas/vendor/ui-kit.css
 *     (theme tokens, Tailwind preflight, the canvas base layer, the kit's
 *     own utilities) + `kitCss`: the server-generated Tailwind utilities for
 *     the classes this canvas uses (src/agent/canvas-compiler.ts)
 *   - tsx mode runs SERVER-COMPILED JS (no in-browser compiler): React 19
 *     (/canvas/vendor/react.js) + the kit (ui-kit.js), plus ui-kit-charts.js /
 *     ui-kit-icons.js only when the compiled code imports those names
 *   - the shared runtime loads from /canvas/runtime.js; the per-render
 *     bootstrap only sets window.__serverOrigin / window.__sessionId
 *   - no CDN anywhere
 *
 * Pure string in → string out: unit-testable without a DOM.
 */

export type KitChunk = "charts" | "icons";

export interface IframeDocumentOptions {
  /** html mode: the node's markup (wrapped in #slide-root if absent). */
  html?: string;
  /** html mode: the node's stylesheet. */
  css?: string;
  /** html mode: the node's inline script. */
  js?: string;
  /** tsx mode: the server-compiled module body (canvas-compiler output). */
  compiled?: string;
  /** tsx mode: on-demand kit bundles the compiled code needs. */
  chunks?: KitChunk[];
  /** Server-generated Tailwind utilities for this canvas (both modes). */
  kitCss?: string;
  sessionId?: string;
  serverOrigin?: string;
  /** "html" (default) or "tsx". */
  mode?: "html" | "tsx";
  /** Agent canvas dir the entry file lives in ("main" by default). */
  agentDir?: string;
  /**
   * Portal boxes: set when this document renders INSIDE a sub-agent box
   * (nested iframe). The runtime then skips the portal-box host logic and
   * its parent (the main canvas runtime) relays submits tagged with the box.
   */
  box?: string;
  /** The canvas's saved state (state.json): the page starts with it. */
  state?: Record<string, unknown>;
}

/**
 * Live canvas `<base href>`: agent-authored html references sibling files
 * (styles.css, app.js, data.json) RELATIVELY; they resolve against the
 * same-origin file route GET /api/canvas/files/<sessionId>/<agentDir>/…,
 * which maps the session to its workspace server-side. Root-relative
 * vendor/runtime URLs (/canvas/...) are unaffected by the base.
 */
export function canvasFileBaseHref(serverOrigin: string, sessionId: string, agentDir = "main"): string {
  return `${serverOrigin}/api/canvas/files/${encodeURIComponent(sessionId)}/${encodeURIComponent(agentDir)}/`;
}

function baseHrefFor(serverOrigin: string, sessionId: string, agentDir: string): string {
  // No session → no file route to point at; fall back to the server root.
  return sessionId ? canvasFileBaseHref(serverOrigin, sessionId, agentDir) : `${serverOrigin || ""}/`;
}

/** Escape `</script` so inline code cannot terminate its own <script> tag. */
function escapeScriptClose(code: string): string {
  return code.replace(/<\/script/gi, "<\\/script");
}

/** Escape `</style` so inline CSS cannot terminate its own <style> tag. */
function escapeStyleClose(css: string): string {
  return css.replace(/<\/style/gi, "<\\/style");
}

/** JSON that is safe inside an inline <script> (no `</script`, no U+2028/9). */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * The per-render bootstrap: session identity + the canvas's saved state
 * (state.json, read by runtime.js into window.canvas). The runtime owns
 * everything else.
 */
function bootstrapScript(
  serverOrigin: string,
  sessionId: string,
  box?: string,
  state?: Record<string, unknown>
): string {
  return `<script>
    window.__serverOrigin = ${JSON.stringify(serverOrigin)};
    window.__sessionId = ${JSON.stringify(sessionId)};${
      box ? `\n    window.__canvasBox = ${JSON.stringify(box)};` : ""
    }
    window.__canvasInitialState = ${scriptJson(state ?? {})};
  </script>`;
}

/**
 * A canvas file URL (public/canvas). Production builds append the content
 * hash of public/canvas (next.config.ts) and serve it `immutable`, so a
 * loading canvas never waits on the server for its runtime and kit.
 */
export function canvasAsset(pathname: string): string {
  const version = process.env.CANVAS_ASSET_VERSION;
  return version ? `${pathname}?v=${version}` : pathname;
}

/** The runtime + the text-box history logic it uses (loaded first). */
function runtimeScripts(): string {
  return `<script src="${canvasAsset("/canvas/input-history.js")}"></script>
  <script src="${canvasAsset("/canvas/runtime.js")}"></script>`;
}

/** The session theme's canvas.css (GET /api/canvas/theme/<sessionId>). */
export function canvasThemeHref(sessionId: string): string {
  return `/api/canvas/theme/${encodeURIComponent(sessionId)}`;
}

/**
 * Shared head: kit stylesheet + this canvas's generated utilities + the
 * session theme's canvas.css (after the kit, so any theme CSS wins; the
 * agent's own styles come after it).
 */
function kitStyles(kitCss: string, sessionId: string): string {
  return `<link rel="stylesheet" href="${canvasAsset("/canvas/vendor/ui-kit.css")}" />${
    kitCss ? `\n  <style data-canvas-kit-css>${escapeStyleClose(kitCss)}</style>` : ""
  }${sessionId ? `\n  <link rel="stylesheet" data-canvas-theme href="${canvasThemeHref(sessionId)}" />` : ""}`;
}

/** Build the full srcdoc for a canvas iframe. */
export function buildIframeDocument(options: IframeDocumentOptions): string {
  const {
    html = "",
    css = "",
    js = "",
    compiled = "",
    chunks = [],
    kitCss = "",
    sessionId = "",
    serverOrigin = "",
    mode = "html",
    agentDir = "main",
    box,
    state,
  } = options;

  const baseHref = baseHrefFor(serverOrigin, sessionId, agentDir);
  if (mode === "tsx") {
    return buildTsxDocument(compiled, chunks, kitCss, sessionId, serverOrigin, baseHref, box, state);
  }
  return buildHtmlDocument(html, css, js, kitCss, sessionId, serverOrigin, baseHref, box, state);
}

function buildHtmlDocument(
  html: string,
  css: string,
  js: string,
  kitCss: string,
  sessionId: string,
  serverOrigin: string,
  baseHref: string,
  box?: string,
  state?: Record<string, unknown>
): string {
  const raw = html || "";
  const hasHtmlTag = /^\s*(<!DOCTYPE|<html)/i.test(raw);

  const headBundle = `<meta charset="utf-8" />
  <base href="${baseHref}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${kitStyles(kitCss, sessionId)}${css ? `\n  <style data-canvas-node-css>${escapeStyleClose(css)}</style>` : ""}
  ${bootstrapScript(serverOrigin, sessionId, box, state)}
  ${runtimeScripts()}`;

  if (hasHtmlTag) {
    if (/<\/head>/i.test(raw)) {
      // The agent's own <head> content (its <style>s) comes AFTER the kit.
      if (/<head[^>]*>/i.test(raw)) return raw.replace(/<head[^>]*>/i, (m) => `${m}${headBundle}`);
      return raw.replace(/<\/head>/i, `${headBundle}</head>`);
    }
    if (/<body/i.test(raw)) {
      return raw.replace(/<body/i, `${headBundle}<body`);
    }
    // No <head>/<body>: right after the leading doctype / <html> tag — never
    // before the doctype (that would put the page in quirks mode).
    return raw.replace(/^\s*(<!DOCTYPE[^>]*>)?\s*(<html[^>]*>)?/i, (m) => `${m}${headBundle}\n`);
  }

  return `<!DOCTYPE html>
<html>
<head>
  ${headBundle}
</head>
<body>
  ${htmlFragmentBody(raw, js)}
</body>
</html>`;
}

/**
 * The <body> content of an html-mode FRAGMENT document (markup wrapped in
 * #slide-root if absent, then the node's inline js).
 */
export function htmlFragmentBody(html: string, js = ""): string {
  const raw = html || "";
  const root = /id\s*=\s*["']slide-root["']/.test(raw) ? raw : `<div id="slide-root">${raw}</div>`;
  const script = js ? `<script>\ntry {\n${escapeScriptClose(js)}\n} catch (e) { console.error(e); }\n<\/script>` : "";
  return `${root}\n  ${script}`;
}

/** Hooks every canvas module may use without importing them. */
const IMPLICIT_HOOKS = "useState, useEffect, useRef, useMemo, useCallback, useReducer, useContext, createContext, Fragment";

/**
 * The tsx module script: defines window.__canvasModule(module, exports,
 * require) around the server-compiled code; runtime.js runs it and renders
 * its default export (or App) into the iframe's ONE React root.
 */
export function tsxModuleScript(compiled: string): string {
  return `<script>
window.__canvasModule = function (module, exports, require) {
  var React = window.React;
  var { ${IMPLICIT_HOOKS} } = React;
  var useCanvasState = window.useCanvasState;
  var useTasks = window.useTasks;
  var useShell = window.useShell;
  (function () {
${escapeScriptClose(compiled)}
  })();
};
window.__canvasMountTsx();
</script>`;
}

function buildTsxDocument(
  compiled: string,
  chunks: KitChunk[],
  kitCss: string,
  sessionId: string,
  serverOrigin: string,
  baseHref: string,
  box?: string,
  state?: Record<string, unknown>
): string {
  const chunkScripts = chunks
    .map((c) => `\n  <script src="${canvasAsset(`/canvas/vendor/ui-kit-${c}.js`)}"></script>`)
    .join("");
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <base href="${baseHref}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${kitStyles(kitCss, sessionId)}
  <script src="${canvasAsset("/canvas/vendor/react.js")}"></script>
  <script src="${canvasAsset("/canvas/vendor/ui-kit.js")}"></script>${chunkScripts}
  ${bootstrapScript(serverOrigin, sessionId, box, state)}
  ${runtimeScripts()}
</head>
<body>
  <div id="root"></div>
  ${tsxModuleScript(compiled)}
</body>
</html>`;
}
