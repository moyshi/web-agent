/**
 * Sent text bubbles:
 *  - runtime.js reports, with canvas.submit, the text boxes the user typed in
 *    and sent ({ text, key, rect }); non-text fields, untyped and empty ones
 *    are left out; a box page's rects get the box frame's offset;
 *  - host side (sent-bubbles.ts): validation, iframe → page coordinates,
 *    stacking (newest right above the box, max 3), keyframes.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  BUBBLE_MAX_PER_BOX,
  bubbleKeyframes,
  parseSentMoves,
  parseSentTexts,
  pushStack,
  stackTops,
  toHostRect,
} from "@/app/session/[id]/sent-bubbles";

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
  name = "";
  value = "";
  entries: [string, unknown][] = [];
  elements: FakeEl[] | undefined;
  rect = { left: 0, top: 0, width: 160, height: 32 };
  constructor(public tag = "div", public tagName = tag.toUpperCase()) {}
  setAttribute(n: string, v: string) { this.attrs[n] = String(v); if (n === "id") this.id = v; }
  getAttribute(n: string) { return n in this.attrs ? this.attrs[n] : null; }
  hasAttribute(n: string) { return n in this.attrs; }
  removeAttribute(n: string) { delete this.attrs[n]; }
  appendChild(c: FakeEl) { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c: FakeEl) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  addEventListener() {}
  dispatched: string[] = [];
  dispatchEvent(e: { type: string }) { this.dispatched.push(e.type); return true; }
  set innerHTML(_html: string) { this.lastChild = { textContent: "" }; }
  getBoundingClientRect() { return { ...this.rect, right: this.rect.left + this.rect.width, bottom: this.rect.top + this.rect.height }; }
  closest(sel: string) { return sel.split(",").some((p) => p.trim() === this.tag) ? this : null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  nodeType = 1;
}

function field(tag: "input" | "textarea", opts: { type?: string; name?: string; value?: string; rect?: Partial<FakeEl["rect"]> }) {
  const el = new FakeEl(tag);
  if (opts.type !== undefined) el.setAttribute("type", opts.type);
  el.name = opts.name ?? "";
  el.value = opts.value ?? "";
  el.rect = { ...el.rect, ...opts.rect };
  return el;
}

function loadRuntime() {
  const posted: any[] = [];
  const docListeners: Record<string, Function[]> = {};
  const winListeners: Record<string, Function[]> = {};
  const body = new FakeEl("body");
  let pageFields: FakeEl[] = [];
  const parent = { postMessage: (m: any) => posted.push(m) };
  const doc: any = {
    head: new FakeEl("head"),
    body,
    documentElement: new FakeEl("html"),
    readyState: "complete",
    createElement: (t: string) => new FakeEl(t),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: (sel: string) => (sel === "input, textarea" ? pageFields : []),
    addEventListener: (t: string, f: Function) => (docListeners[t] ||= []).push(f),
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
    WeakSet,
    FormData: class {
      list: [string, unknown][];
      constructor(form?: FakeEl) { this.list = form ? [...form.entries] : []; }
      append(k: string, v: unknown) { this.list.push([k, v]); }
      forEach(f: (v: unknown, k: string) => void) { for (const [k, v] of this.list) f(v, k); }
    },
    CustomEvent: class { constructor(public type: string) {} },
    Event: class { constructor(public type: string) {} },
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: (f: Function) => setTimeout(f, 0),
    cancelAnimationFrame: clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const src = fs.readFileSync(path.join(process.cwd(), "public", "canvas", "runtime.js"), "utf8");
  vm.runInContext(src, vm.createContext(sandbox));
  const type = (el: FakeEl) => (docListeners.input || []).forEach((f) => f({ type: "input", target: el }));
  const submits = () => posted.filter((m) => m.type === "canvas.submit");
  const moves = () => posted.filter((m) => m.type === "canvas.sent_move");
  const resize = () => (winListeners.resize || []).forEach((f) => f({ type: "resize" }));
  const fromParent = (data: any) => (winListeners.message || []).forEach((f) => f({ source: parent, data }));
  return { win: sandbox, type, submits, moves, resize, fromParent, setPageFields: (f: FakeEl[]) => (pageFields = f) };
}

function formWith(fields: FakeEl[]) {
  const form = new FakeEl("form");
  form.elements = fields;
  form.entries = fields.filter((f) => f.name).map((f) => [f.name, f.value]);
  return form;
}

describe("runtime: typed texts sent with canvas.submit", () => {
  it("submitForm reports each typed text field with its rect", () => {
    const rt = loadRuntime();
    const text = field("input", { name: "text", value: "hello there", rect: { left: 20, top: 400, width: 300, height: 36 } });
    const note = field("textarea", { name: "note", value: "line 1\nline 2", rect: { left: 20, top: 300, width: 300, height: 80 } });
    const email = field("input", { type: "email", name: "mail", value: "a@b.c" });
    rt.type(text);
    rt.type(note);
    rt.type(email);
    rt.win.submitForm(formWith([text, note, email]), "reply");
    expect(rt.submits()[0].sent).toEqual([
      { text: "hello there", key: "text", rect: { left: 20, top: 400, width: 300, height: 36 } },
      { text: "line 1\nline 2", key: "note", rect: { left: 20, top: 300, width: 300, height: 80 } },
      { text: "a@b.c", key: "mail", rect: { left: 0, top: 0, width: 160, height: 32 } },
    ]);
  });

  it("leaves out non-text fields, untyped (pre-filled) and empty ones", () => {
    const rt = loadRuntime();
    const check = field("input", { type: "checkbox", name: "ok", value: "on" });
    const radio = field("input", { type: "radio", name: "pick", value: "a" });
    const hidden = field("input", { type: "hidden", name: "h", value: "x" });
    const pass = field("input", { type: "password", name: "pw", value: "secret" });
    const prefilled = field("input", { name: "pre", value: "default" });
    const empty = field("input", { name: "e", value: "   " });
    const select = field("input", { name: "sel", value: "v" });
    select.tagName = "SELECT";
    [check, radio, hidden, pass, empty, select].forEach(rt.type);
    rt.win.submitForm(formWith([check, radio, hidden, pass, prefilled, empty, select]), "reply");
    expect(rt.submits()[0].sent).toBeUndefined();
  });

  it("an unnamed field (not sent by submitForm) is left out", () => {
    const rt = loadRuntime();
    const named = field("input", { name: "q", value: "find" });
    const unnamed = field("input", { value: "ignored" });
    rt.type(named);
    rt.type(unnamed);
    rt.win.submitForm(formWith([named, unnamed]), "search");
    expect(rt.submits()[0].sent.map((s: any) => s.text)).toEqual(["find"]);
  });

  it("submit(data): typed fields whose text is one of the sent values", () => {
    const rt = loadRuntime();
    const a = field("input", { value: "sent text", rect: { left: 5, top: 6, width: 100, height: 30 } });
    const b = field("input", { value: "not sent" });
    rt.type(a);
    rt.type(b);
    rt.setPageFields([a, b]);
    rt.win.submit({ action: "reply", form_data: { text: "sent text" } });
    expect(rt.submits()[0].sent).toEqual([{ text: "sent text", key: "@5,6", rect: { left: 5, top: 6, width: 100, height: 30 } }]);
  });

  it("a button click with no typed text sends no `sent` list", () => {
    const rt = loadRuntime();
    rt.win.submit("approve");
    expect(rt.submits()[0]).not.toHaveProperty("sent");
  });

  it("after a send, a page resize reports the sent boxes' new rects (canvas.sent_move)", async () => {
    const rt = loadRuntime();
    const text = field("textarea", { name: "prompt", value: "hi", rect: { left: 400, top: 300, width: 600, height: 80 } });
    const other = field("input", { name: "other", value: "x" });
    rt.type(text);
    rt.win.submitForm(formWith([text, other]), "welcome_prompt");
    // The Activity panel opens: the canvas narrows and the centred box shifts left.
    text.rect = { left: 150, top: 300, width: 600, height: 80 };
    rt.resize();
    rt.resize(); // throttled to one report per frame
    await new Promise((r) => setTimeout(r, 5));
    expect(rt.moves()).toEqual([
      { type: "canvas.sent_move", sent: [{ text: "", key: "prompt", rect: { left: 150, top: 300, width: 600, height: 80 } }] },
    ]);
  });

  it("no send, no sent_move on resize; a removed box is not reported", async () => {
    const rt = loadRuntime();
    rt.resize();
    await new Promise((r) => setTimeout(r, 5));
    expect(rt.moves()).toEqual([]);
    const text = field("input", { name: "text", value: "hi" });
    rt.type(text);
    rt.win.submitForm(formWith([text]), "reply");
    text.isConnected = false;
    rt.resize();
    await new Promise((r) => setTimeout(r, 5));
    expect(rt.moves()).toEqual([]);
  });

  it("the sent text leaves its box (emptied, input event for React); unsent fields keep theirs", () => {
    const rt = loadRuntime();
    const text = field("textarea", { name: "text", value: "hello" });
    const pre = field("input", { name: "pre", value: "default" });
    rt.type(text);
    rt.win.submitForm(formWith([text, pre]), "reply");
    expect(rt.submits()[0].sent.map((s: any) => s.text)).toEqual(["hello"]);
    expect(text.value).toBe("");
    expect(text.dispatched).toContain("input");
    expect(pre.value).toBe("default");
  });

  it("submit(data) empties the typed box whose text was sent", () => {
    const rt = loadRuntime();
    const a = field("input", { value: "sent text" });
    rt.type(a);
    rt.setPageFields([a]);
    rt.win.submit({ action: "reply", form_data: { text: "sent text" } });
    expect(a.value).toBe("");
  });

  it("unlocked without a save (pending_clear): the text comes back, unless new text was typed", () => {
    const rt = loadRuntime();
    const a = field("input", { name: "a", value: "first" });
    const b = field("input", { name: "b", value: "second" });
    rt.type(a);
    rt.type(b);
    rt.win.submitForm(formWith([a, b]), "reply");
    expect([a.value, b.value]).toEqual(["", ""]);
    b.value = "new text";
    rt.fromParent({ type: "canvas.pending_clear" });
    expect(a.value).toBe("first");
    expect(b.value).toBe("new text");
    // A later unlock does not restore again.
    a.value = "";
    rt.fromParent({ type: "canvas.pending_clear" });
    expect(a.value).toBe("");
  });

  it("box relay offsets rects by the box frame (rect + border)", () => {
    const rt = loadRuntime();
    const out = rt.win.__canvasOffsetSent(
      [{ text: "hi", key: "text", rect: { left: 10, top: 20, width: 100, height: 30 } }, { bad: true }],
      { left: 300, top: 50 },
      { left: 1, top: 1 }
    );
    expect(out).toEqual([{ text: "hi", key: "text", rect: { left: 311, top: 71, width: 100, height: 30 } }]);
  });
});

describe("host: sent bubbles", () => {
  it("parseSentMoves keeps keyed items with a valid rect, text not needed", () => {
    expect(parseSentMoves(undefined)).toEqual([]);
    expect(
      parseSentMoves([
        { text: "", key: "prompt", rect: { left: 1, top: 2, width: 3, height: 4 } },
        { key: "", rect: { left: 1, top: 2, width: 3, height: 4 } },
        { key: "bad", rect: { left: 1, top: 2, width: 0, height: 4 } },
        null,
      ])
    ).toEqual([{ key: "prompt", rect: { left: 1, top: 2, width: 3, height: 4 } }]);
  });

  it("parseSentTexts keeps only valid items", () => {
    expect(parseSentTexts(undefined)).toEqual([]);
    expect(
      parseSentTexts([
        { text: "ok", key: "k", rect: { left: 1, top: 2, width: 3, height: 4 } },
        { text: "", key: "k", rect: { left: 1, top: 2, width: 3, height: 4 } },
        { text: "zero", rect: { left: 1, top: 2, width: 0, height: 4 } },
        { text: "nan", rect: { left: NaN, top: 2, width: 3, height: 4 } },
        { text: "nokey", rect: { left: 1, top: 2, width: 3, height: 4 } },
        "junk",
      ])
    ).toEqual([
      { text: "ok", key: "k", rect: { left: 1, top: 2, width: 3, height: 4 } },
      { text: "nokey", key: "", rect: { left: 1, top: 2, width: 3, height: 4 } },
    ]);
  });

  it("toHostRect adds the iframe's position and border", () => {
    expect(toHostRect({ left: 10, top: 20, width: 100, height: 30 }, { left: 400, top: 60 }, { left: 1, top: 2 })).toEqual({
      left: 411,
      top: 82,
      width: 100,
      height: 30,
    });
  });

  it("stackTops: newest 6px above the box, older ones pushed up", () => {
    expect(stackTops(500, [30, 50, 30])).toEqual([464, 410, 376]);
  });

  it("pushStack keeps the newest 3 per box", () => {
    let stack: number[] = [];
    const dropped: number[] = [];
    for (const n of [1, 2, 3, 4, 5]) {
      const r = pushStack(stack, n);
      stack = r.stack;
      dropped.push(...r.dropped);
    }
    expect(BUBBLE_MAX_PER_BOX).toBe(3);
    expect(stack).toEqual([5, 4, 3]);
    expect(dropped).toEqual([1, 2]);
  });

  it("keyframes fly in from the box, stay, then fade with a small rise", () => {
    const k = bubbleKeyframes(0, 40);
    expect(k[0]).toMatchObject({ transform: "translate(0px, 40px) scale(.96)", opacity: 0.2, offset: 0 });
    expect(k.map((f) => f.offset)).toEqual([0, 0.03, 0.07, 0.88, 1]);
    expect(k[4]).toMatchObject({ transform: "translateY(-6px)", opacity: 0 });
  });
});
