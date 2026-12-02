import { afterEach, describe, it, expect } from "vitest";
import { buildIframeDocument, canvasAsset, htmlFragmentBody, tsxModuleScript } from "@/renderer/iframe-document";

/**
 * The served iframe runtime: srcdocs load the vendored kit
 * (/canvas/vendor/ui-kit.css, react.js, ui-kit*.js) + /canvas/runtime.js +
 * a tiny inline bootstrap. No in-browser compiler, no CDN.
 */

describe("versioned canvas files (production build)", () => {
  afterEach(() => {
    delete process.env.CANVAS_ASSET_VERSION;
  });

  it("no version (dev, tests) → plain URLs", () => {
    expect(canvasAsset("/canvas/runtime.js")).toBe("/canvas/runtime.js");
  });

  it("every kit + runtime URL carries ?v=<hash> in both modes", () => {
    process.env.CANVAS_ASSET_VERSION = "abc123";
    const html = buildIframeDocument({ html: "<p>x</p>", sessionId: "s" });
    const tsx = buildIframeDocument({ mode: "tsx", compiled: "", chunks: ["icons"], sessionId: "s" });
    expect(html).toContain('href="/canvas/vendor/ui-kit.css?v=abc123"');
    expect(html).toContain('<script src="/canvas/runtime.js?v=abc123"></script>');
    for (const f of ["vendor/react.js", "vendor/ui-kit.js", "vendor/ui-kit-icons.js", "runtime.js"]) {
      expect(tsx).toContain(`<script src="/canvas/${f}?v=abc123"></script>`);
    }
    expect(tsx).not.toMatch(/\/canvas\/[\w/.-]+\.(js|css)"/); // nothing left unversioned
  });
});

describe("buildIframeDocument (served iframe runtime)", () => {
  const htmlDoc = buildIframeDocument({
    html: "<div id='slide-root'><button data-action='go'>Go</button></div>",
    css: "button { color: red; }",
    js: "console.log('ready');",
    kitCss: ".p-6{padding:1.5rem}",
    sessionId: "sess-1",
    serverOrigin: "http://127.0.0.1:3000",
  });

  it("html mode: kit stylesheet + generated utilities + runtime + bootstrap, no runtime Tailwind", () => {
    expect(htmlDoc).toContain('<link rel="stylesheet" href="/canvas/vendor/ui-kit.css" />');
    expect(htmlDoc).toContain("<style data-canvas-kit-css>.p-6{padding:1.5rem}</style>");
    expect(htmlDoc).not.toContain("tailwind.js");
    expect(htmlDoc).not.toContain("react.js"); // html slides stay light
    expect(htmlDoc).toContain('<script src="/canvas/runtime.js"></script>');
    expect(htmlDoc).toContain('window.__serverOrigin = "http://127.0.0.1:3000";');
    expect(htmlDoc).toContain('window.__sessionId = "sess-1";');
  });

  it("html mode: wraps fragment markup in #slide-root and appends the node's js", () => {
    expect(htmlDoc).toContain("<div id='slide-root'>");
    expect(htmlDoc).toContain("console.log('ready');");
    expect(htmlDoc).toContain('<base href="http://127.0.0.1:3000/api/canvas/files/sess-1/main/" />');
  });

  it("full-bleed: plain #slide-root wrapper, no card, no double root", () => {
    const frag = buildIframeDocument({ html: "<p>x</p>", sessionId: "s", serverOrigin: "http://localhost:3000" });
    expect(frag).toContain('<div id="slide-root"><p>x</p></div>');
    expect(frag).not.toContain("max-w-5xl");
    expect(htmlDoc.match(/slide-root/g)).toHaveLength(1);
    const tsx = buildIframeDocument({ compiled: "", mode: "tsx" });
    expect(tsx).toContain('<div id="root"></div>');
  });

  it("html mode: full documents get the bundle at the START of <head> (their own styles win)", () => {
    const fullDoc = buildIframeDocument({
      html: "<!DOCTYPE html><html><head><title>x</title><style>b{}</style></head><body><p>hi</p></body></html>",
      sessionId: "s",
      serverOrigin: "http://localhost:3000",
    });
    const head = fullDoc.slice(0, fullDoc.indexOf("</head>"));
    expect(head.indexOf("ui-kit.css")).toBeLessThan(head.indexOf("<style>b{}"));
    expect(head).toContain('<script src="/canvas/runtime.js"></script>');
    expect(fullDoc).toContain("<title>x</title>");
  });

  it("html mode: a full document without <head>/<body> keeps its doctype first (no quirks mode)", () => {
    for (const html of ["<!DOCTYPE html>\n<html lang='en'><p>hi</p></html>", "<!doctype html><p>hi</p>", "<html><p>hi</p></html>"]) {
      const doc = buildIframeDocument({ html, sessionId: "s", serverOrigin: "http://localhost:3000" });
      expect(doc.trimStart().slice(0, 5).toLowerCase()).toBe(html.slice(0, 5).toLowerCase());
      expect(doc.indexOf("ui-kit.css")).toBeGreaterThan(doc.search(/<!doctype|<html/i));
      expect(doc.indexOf("ui-kit.css")).toBeLessThan(doc.indexOf("<p>hi</p>"));
    }
  });

  it("tsx mode: React 19 + kit core, server-compiled module, no Babel", () => {
    const tsxDoc = buildIframeDocument({
      compiled: "exports.default = function App() { return null; };",
      sessionId: "sess-2",
      serverOrigin: "http://127.0.0.1:3000",
      mode: "tsx",
    });
    expect(tsxDoc).toContain('<script src="/canvas/vendor/react.js"></script>');
    expect(tsxDoc).toContain('<script src="/canvas/vendor/ui-kit.js"></script>');
    expect(tsxDoc).not.toContain("ui-kit-charts.js");
    expect(tsxDoc).not.toContain("ui-kit-icons.js");
    expect(tsxDoc).not.toMatch(/babel/i);
    expect(tsxDoc).toContain("window.__canvasModule = function (module, exports, require)");
    expect(tsxDoc).toContain("exports.default = function App()");
    expect(tsxDoc).toContain("window.__canvasMountTsx();");
    expect(tsxDoc).toContain('window.__sessionId = "sess-2";');
  });

  it("tsx mode: loads charts/icons bundles only when asked", () => {
    const doc = buildIframeDocument({ compiled: "", chunks: ["charts", "icons"], mode: "tsx" });
    expect(doc).toContain('<script src="/canvas/vendor/ui-kit-charts.js"></script>');
    expect(doc).toContain('<script src="/canvas/vendor/ui-kit-icons.js"></script>');
  });

  it("escapes </script> and </style> in inline code", () => {
    const mod = tsxModuleScript("const s = '</script>';");
    expect(mod.match(/<\/script>/g)).toHaveLength(1); // only the real closing tag
    const doc = buildIframeDocument({ html: "<p/>", kitCss: "a{}</style><b>" });
    expect(doc).toContain("a{}<\\/style><b>");
  });

  it("html mode: the node css style tag is addressable", () => {
    expect(htmlDoc).toContain("<style data-canvas-node-css>button { color: red; }</style>");
    expect(htmlDoc).toContain(htmlFragmentBody("<div id='slide-root'><button data-action='go'>Go</button></div>", "console.log('ready');"));
  });

  it("contains no CDN URLs in any mode", () => {
    const docs = [
      htmlDoc,
      buildIframeDocument({ html: "<p>x</p>", sessionId: "s", serverOrigin: "http://localhost:3000" }),
      buildIframeDocument({ compiled: "", chunks: ["charts", "icons"], sessionId: "s", serverOrigin: "http://localhost:3000", mode: "tsx" }),
    ];
    const cdnPattern = /https?:\/\/[^\s"'`)]*(?:cdn\.|unpkg\.com|googleapis\.com|gstatic\.com|jsdelivr\.net)/i;
    for (const doc of docs) {
      expect(doc.match(cdnPattern), `CDN reference in document:\n${doc.match(cdnPattern)?.[0] ?? ""}`).toBeNull();
    }
  });
});
