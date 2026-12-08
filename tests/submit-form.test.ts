/**
 * submitForm (public/canvas/runtime.js):
 *  - a repeated field name (checkbox group, multi-select) → array; once → string;
 *  - files are uploaded first (page locked meanwhile), then sent as saved
 *    paths in place of the field + form_data.attachments; empty file inputs
 *    are dropped; an upload error unlocks, shows a red toast, sends nothing.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

class FakeEl {
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  children: FakeEl[] = [];
  parentNode: FakeEl | null = null;
  isConnected = true;
  textContent = "";
  lastChild: { textContent: string } | null = null;
  offsetHeight = 24;
  offsetWidth = 160;
  clientWidth = 160;
  scrollWidth = 150;
  id = "";
  events: string[] = [];
  entries: [string, unknown][] = [];
  fileInputs: { name: string; multiple: boolean }[] = [];
  constructor(public tag = "div") {}
  setAttribute(n: string, v: string) { this.attrs[n] = String(v); if (n === "id") this.id = v; }
  getAttribute(n: string) { return n in this.attrs ? this.attrs[n] : null; }
  hasAttribute(n: string) { return n in this.attrs; }
  removeAttribute(n: string) { delete this.attrs[n]; }
  appendChild(c: FakeEl) { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c: FakeEl) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  addEventListener() {}
  dispatchEvent(e: { type: string }) { this.events.push(e.type); return true; }
  set innerHTML(_html: string) { this.lastChild = { textContent: "" }; }
  getBoundingClientRect() { return { left: 0, top: 0, bottom: 32, right: 160, width: 160, height: 32 }; }
  closest(sel: string) { return sel.split(",").some((p) => p.trim() === this.tag) ? this : null; }
  querySelector() { return null; }
  querySelectorAll() { return this.fileInputs; }
  nodeType = 1;
}

const file = (name: string, size = 10) => ({ name, size, type: "text/plain" });
const emptyFile = () => ({ name: "", size: 0, type: "application/octet-stream" });

function loadRuntime(fetchImpl: (url: string, init: any) => Promise<any>) {
  const posted: any[] = [];
  const winListeners: Record<string, Function[]> = {};
  const body = new FakeEl("body");
  const html = new FakeEl("html");
  const parent = { postMessage: (m: any) => posted.push(m) };
  const fetches: { url: string; sent: [string, any][] }[] = [];
  const doc: any = {
    head: new FakeEl("head"),
    body,
    documentElement: html,
    readyState: "complete",
    createElement: (t: string) => new FakeEl(t),
    getElementById: (id: string) => body.children.find((e) => e.id === id) ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const sandbox: any = {
    __sessionId: "sess-1",
    parent,
    document: doc,
    innerWidth: 1000,
    innerHeight: 700,
    addEventListener: (t: string, f: Function) => (winListeners[t] ||= []).push(f),
    removeEventListener: () => {},
    getComputedStyle: () => ({ getPropertyValue: () => "", position: "relative" }),
    location: { origin: "http://x", pathname: "/session/sess-1", search: "" },
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    FormData: class {
      list: [string, unknown][];
      constructor(form?: FakeEl) { this.list = form ? [...form.entries] : []; }
      append(k: string, v: unknown) { this.list.push([k, v]); }
      forEach(f: (v: unknown, k: string) => void) { for (const [k, v] of this.list) f(v, k); }
    },
    CustomEvent: class { constructor(public type: string) {} },
    fetch: (url: string, init: any) => {
      fetches.push({ url, sent: init.body.list });
      return fetchImpl(url, init);
    },
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: (f: Function) => setTimeout(f, 0),
    cancelAnimationFrame: clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const src = fs.readFileSync(path.join(process.cwd(), "public", "canvas", "runtime.js"), "utf8");
  vm.runInContext(src, vm.createContext(sandbox));
  const submits = () => posted.filter((m) => m.type === "canvas.submit");
  const toast = () => body.children.find((e) => e.id === "canvas-error-toast") ?? null;
  return { win: sandbox, html, submits, fetches, toast };
}

const ok = (files: { name: string; path: string; size: number }[]) =>
  Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ files }) });
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("submitForm repeated names", () => {
  it("a name sent twice or more becomes an array; once stays a string", () => {
    const rt = loadRuntime(() => Promise.reject(new Error("no fetch")));
    const form = new FakeEl("form");
    form.entries = [["text", "hi"], ["tags", "a"], ["tags", "b"], ["tags", "c"], ["pick", "x"], ["pick", "y"]];
    rt.win.submitForm(form, "reply");
    expect(rt.submits()[0].payload.form_data).toEqual({ text: "hi", tags: ["a", "b", "c"], pick: ["x", "y"] });
    expect(rt.fetches).toHaveLength(0);
  });

  it("an empty file input is dropped and nothing is uploaded", () => {
    const rt = loadRuntime(() => Promise.reject(new Error("no fetch")));
    const form = new FakeEl("form");
    form.entries = [["text", "hi"], ["files", emptyFile()]];
    rt.win.submitForm(form, "reply");
    expect(rt.submits()[0].payload.form_data).toEqual({ text: "hi" });
    expect(rt.fetches).toHaveLength(0);
  });
});

describe("submitForm files", () => {
  it("uploads first (page locked), then sends the paths + attachments", async () => {
    let resolve!: (v: any) => void;
    const rt = loadRuntime(() => new Promise((r) => (resolve = r)));
    const form = new FakeEl("form");
    form.fileInputs = [{ name: "files", multiple: true }];
    form.entries = [["text", "see"], ["files", file("a.txt")], ["cv", file("cv.pdf")]];
    rt.win.submitForm(form, "reply", { pending: "Reading…" });

    expect(rt.fetches[0].url).toBe("/api/sessions/sess-1/uploads");
    expect(rt.fetches[0].sent.map(([k, v]) => [k, v.name])).toEqual([["files", "a.txt"], ["cv", "cv.pdf"]]);
    expect(rt.submits()).toHaveLength(0);
    expect(rt.html.hasAttribute("data-canvas-pending")).toBe(true); // locked while uploading
    rt.win.submitForm(form, "reply"); // a second submit while uploading is dropped
    expect(rt.fetches).toHaveLength(1);

    resolve(await ok([{ name: "a.txt", path: "/w/a.txt", size: 10 }, { name: "cv.pdf", path: "/w/cv.pdf", size: 10 }]));
    await flush();
    await flush();
    expect(rt.submits()).toHaveLength(1);
    const fd = rt.submits()[0].payload.form_data;
    // `files` is a multiple input → array even for one file; `cv` (single) → string.
    expect(fd).toEqual({ text: "see", files: ["/w/a.txt"], cv: "/w/cv.pdf", attachments: ["/w/a.txt", "/w/cv.pdf"] });
    expect(rt.submits()[0].pending).toBe("Reading…");
    expect(rt.html.hasAttribute("data-canvas-pending")).toBe(true); // still locked until the agent answers
    expect(form.events).toContain("canvas:files-sent");
  });

  it("several files under one name become an array", async () => {
    const rt = loadRuntime(() =>
      ok([{ name: "a", path: "/w/a", size: 1 }, { name: "b", path: "/w/b", size: 1 }])
    );
    const form = new FakeEl("form");
    form.entries = [["files", file("a")], ["files", file("b")]];
    rt.win.submitForm(form, "reply");
    await flush();
    await flush();
    expect(rt.submits()[0].payload.form_data).toEqual({ files: ["/w/a", "/w/b"], attachments: ["/w/a", "/w/b"] });
  });

  it("an upload error unlocks the page, shows a red toast and sends nothing", async () => {
    const rt = loadRuntime(() =>
      Promise.resolve({ ok: false, status: 413, json: () => Promise.resolve({ error: '"big.bin" is too large' }) })
    );
    const form = new FakeEl("form");
    form.entries = [["files", file("big.bin")]];
    rt.win.submitForm(form, "reply");
    await flush();
    await flush();
    expect(rt.submits()).toHaveLength(0);
    expect(rt.html.hasAttribute("data-canvas-pending")).toBe(false);
    expect(rt.toast()?.textContent).toBe('Upload failed: "big.bin" is too large');
    expect(rt.toast()?.getAttribute("role")).toBe("alert");
    expect(form.events).not.toContain("canvas:files-sent");
  });
});
