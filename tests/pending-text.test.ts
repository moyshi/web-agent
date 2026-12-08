/**
 * Pending text on submits (public/canvas/runtime.js):
 *  - submit/submitForm take { pending } → spinner + text under the control,
 *    sending locked (no second submit, busy hint; links and other buttons
 *    stay free) until a save reloads
 *    the page or the parent posts canvas.pending_clear;
 *  - `pending` is never sent to the agent; no text → "Sent · working…";
 *  - the bridge helper + the prompt rule that asks the agent for the text.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { pendingClearMessage, pendingShowMessage } from "@/app/session/[id]/hooks/use-canvas-bridge";
import { CANVAS_SYSTEM_PROMPT } from "@/agent/system-prompt";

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
  isContentEditable = false;
  constructor(public tag = "div") {}
  get tagName() { return this.tag.toUpperCase(); }
  setAttribute(n: string, v: string) { this.attrs[n] = String(v); if (n === "id") this.id = v; }
  getAttribute(n: string) { return n in this.attrs ? this.attrs[n] : null; }
  hasAttribute(n: string) { return n in this.attrs; }
  removeAttribute(n: string) { delete this.attrs[n]; }
  appendChild(c: FakeEl) { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c: FakeEl) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  set innerHTML(_html: string) { this.lastChild = { textContent: "" }; }
  getBoundingClientRect() { return { left: 100, top: 200, bottom: 232, right: 260, width: 160, height: 32 }; }
  /** Inside a <form> (for "form button…" selectors). */
  form: FakeEl | null = null;
  closest(sel: string) {
    const hit = sel.split(",").some((raw) => {
      const p = raw.trim();
      if (p === this.tag) return true;
      const attr = /^\[([\w-]+)\]$/.exec(p);
      if (attr) return this.hasAttribute(attr[1]);
      if (p.startsWith(`form ${this.tag}`)) return !!this.form && !/type=(button|reset)/.test(`type=${this.getAttribute("type")}`);
      return false;
    });
    return hit ? this : null;
  }
  querySelector() { return null; }
  nodeType = 1;
}

function loadRuntime() {
  const posted: any[] = [];
  const winListeners: Record<string, Function[]> = {};
  const docListeners: Record<string, Function[]> = {};
  const head = new FakeEl("head");
  const body = new FakeEl("body");
  const html = new FakeEl("html");
  const all = () => [...head.children, ...body.children];
  const parent = { postMessage: (m: any) => posted.push(m) };
  const doc: any = {
    head,
    body,
    documentElement: html,
    readyState: "complete",
    createElement: (t: string) => new FakeEl(t),
    getElementById: (id: string) => all().find((e) => e.id === id) ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (t: string, f: Function) => (docListeners[t] ||= []).push(f),
  };
  const sandbox: any = {
    __sessionId: "s",
    parent,
    document: doc,
    innerWidth: 1000,
    innerHeight: 700,
    addEventListener: (t: string, f: Function) => (winListeners[t] ||= []).push(f),
    removeEventListener: (t: string, f: Function) => {
      winListeners[t] = (winListeners[t] ?? []).filter((x) => x !== f);
    },
    getComputedStyle: () => ({
      getPropertyValue: () => "",
      position: "relative",
      backgroundColor: "rgb(245, 185, 74)",
      color: "rgb(17, 17, 17)",
      borderRadius: "8px",
      borderTopWidth: "0px",
      borderTopStyle: "none",
      borderTopColor: "rgb(0, 0, 0)",
      fontSize: "14px",
      fontWeight: "500",
    }),
    location: { origin: "http://x", pathname: "/session/s", search: "" },
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    FormData: class {
      constructor(private form: any) {}
      forEach(f: (v: string, k: string) => void) {
        for (const [k, v] of Object.entries(this.form.__entries ?? {})) f(v as string, k);
      }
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

  const overlay = () => body.children.find((e) => e.hasAttribute("data-canvas-pending-el")) ?? null;
  const submits = () => posted.filter((m) => m.type === "canvas.submit");
  const message = (data: any) => (winListeners.message ?? []).forEach((f) => f({ data, source: parent }));
  const click = (target: FakeEl) => {
    let prevented = false;
    let stopped = false;
    const e = {
      type: "click",
      target,
      preventDefault: () => (prevented = true),
      stopImmediatePropagation: () => (stopped = true),
    };
    for (const f of winListeners.click ?? []) f(e);
    if (!stopped) for (const f of docListeners.click ?? []) f(e);
    return { prevented, stopped };
  };
  /** Dispatches a window capture-phase event; reports whether the lock blocked it. */
  const fire = (type: string, target: FakeEl, extra: Record<string, unknown> = {}) => {
    let prevented = false;
    const e = { type, target, ...extra, preventDefault: () => (prevented = true), stopImmediatePropagation() {} };
    for (const f of winListeners[type] ?? []) f(e);
    return prevented;
  };
  const busyHint = () => body.children.find((e) => e.hasAttribute("data-canvas-busy-hint")) ?? null;
  return { win: sandbox, html, head, overlay, busyHint, submits, message, click, fire };
}

describe("runtime.js lock: typing in text fields", () => {
  const field = (tag: string, type?: string) => {
    const el = new FakeEl(tag);
    if (type) el.setAttribute("type", type);
    return el;
  };

  it("blocks all typing in text fields while locked: Space is not dropped alone, letters too", () => {
    const rt = loadRuntime();
    rt.win.submit("go", { pending: "Going…" });
    for (const el of [field("input"), field("input", "search"), field("textarea")]) {
      expect(rt.fire("beforeinput", el, { inputType: "insertText", data: "a" })).toBe(true);
      expect(rt.fire("beforeinput", el, { inputType: "insertText", data: " " })).toBe(true);
      expect(rt.fire("beforeinput", el, { inputType: "insertFromPaste" })).toBe(true);
      expect(rt.fire("keydown", el, { key: "Enter" })).toBe(true); // no send from a field
    }
    const editable = new FakeEl("div");
    editable.isContentEditable = true;
    expect(rt.fire("beforeinput", editable, { inputType: "insertText", data: "a" })).toBe(true);
  });

  it("leaves Space / Enter on buttons, links and checkboxes alone (the click decides), and plain page keys", () => {
    const rt = loadRuntime();
    rt.win.submit("go", { pending: "Going…" });
    expect(rt.fire("keydown", new FakeEl("button"), { key: " " })).toBe(false);
    expect(rt.fire("keydown", new FakeEl("button"), { key: "Enter" })).toBe(false);
    expect(rt.fire("keydown", new FakeEl("a"), { key: "Enter" })).toBe(false);
    expect(rt.fire("keydown", field("input", "checkbox"), { key: " " })).toBe(false);
    expect(rt.fire("beforeinput", field("input", "checkbox"), { inputType: "insertText" })).toBe(false);
    expect(rt.fire("keydown", new FakeEl("div"), { key: " " })).toBe(false); // page scroll stays
    expect(rt.fire("keydown", new FakeEl("button"), { key: "a" })).toBe(false);
  });

  it("text fields are free when not locked, and again after the lock clears", () => {
    const rt = loadRuntime();
    expect(rt.fire("beforeinput", field("input"), { inputType: "insertText", data: " " })).toBe(false);
    expect(rt.fire("keydown", field("input"), { key: " " })).toBe(false);
    rt.win.submit("go", { pending: "Going…" });
    rt.message({ type: "canvas.pending_clear" });
    expect(rt.fire("beforeinput", field("textarea"), { inputType: "insertText", data: " " })).toBe(false);
  });

  it("styles text fields as read-only while locked", () => {
    const rt = loadRuntime();
    rt.win.submit("go", { pending: "Going…" });
    const css = rt.head.children.find((e) => e.id === "canvas-pending-style")?.textContent ?? "";
    expect(css).toContain("cursor:not-allowed");
    expect(css).toContain("textarea,[contenteditable]");
  });
});

describe("runtime.js pending text", () => {
  it("replaces the clicked button in place with the agent's text, locks the page, and never sends `pending`", () => {
    const rt = loadRuntime();
    const btn = new FakeEl("button");
    rt.click(btn); // a real click records the anchor
    rt.win.submit("force_run_js", { pending: "Building the run_js forcing hook…" });

    expect(rt.submits()).toHaveLength(1);
    expect(rt.submits()[0].payload.action).toBe("force_run_js");
    expect(rt.submits()[0].payload).not.toHaveProperty("pending");

    const el = rt.overlay();
    expect(el?.lastChild?.textContent).toBe("Building the run_js forcing hook…");
    expect(el?.getAttribute("role")).toBe("status");
    // Exactly the button's box (rect 100,200 160x32), never bigger, with its look.
    expect(el?.style.top).toBe("200px");
    expect(el?.style.left).toBe("100px");
    expect(el?.style.width).toBe("160px");
    expect(el?.style.height).toBe("32px");
    expect(el?.hasAttribute("data-spinner-only")).toBe(false); // text fits (150 ≤ 160)
    expect(el?.style.background).toContain("rgb(245, 185, 74)");
    expect(el?.style.background).toContain("var(--background");
    expect(el?.style.color).toBe("rgb(17, 17, 17)");
    expect(el?.style.borderRadius).toBe("8px");
    expect(rt.html.hasAttribute("data-canvas-pending")).toBe(true);
    // The button itself is hidden (CSS on this attribute) but keeps its layout space.
    expect(btn.hasAttribute("data-canvas-pending-anchor")).toBe(true);
  });

  it("accepts pending inside the payload object and strips it", () => {
    const rt = loadRuntime();
    rt.win.submit({ action: "go", pending: "Going…", extra: 1 });
    expect(rt.submits()[0].payload).toMatchObject({ action: "go", extra: 1 });
    expect(rt.submits()[0].payload).not.toHaveProperty("pending");
    expect(rt.overlay()?.lastChild?.textContent).toBe("Going…");
  });

  it("falls back to 'Sent · working…' without text, and keeps the legacy submit(x, event) form", () => {
    const rt = loadRuntime();
    let prevented = false;
    rt.win.submit("legacy", { target: new FakeEl("button"), preventDefault: () => (prevented = true) });
    expect(prevented).toBe(true);
    expect(rt.submits()).toHaveLength(1);
    expect(rt.overlay()?.lastChild?.textContent).toBe("Sent · working…");
  });

  it("is locked while pending: a second submit is dropped with a busy hint", () => {
    const rt = loadRuntime();
    rt.win.submit("one", { pending: "One…" });
    expect(rt.busyHint()).toBeNull();
    rt.win.submit("two", { pending: "Two…" });
    expect(rt.submits()).toHaveLength(1);
    expect(rt.busyHint()?.textContent).toContain("still working");
    const form: any = new FakeEl("form");
    form.__entries = { text: "hi" };
    rt.win.submitForm(form, "reply");
    expect(rt.submits()).toHaveLength(1);
  });

  it("only sending is locked: links and plain buttons stay clickable, send controls and form submits are swallowed", () => {
    const rt = loadRuntime();
    rt.win.submit("one", { pending: "One…" });
    // Links and buttons without a send marker: free (a submit() inside is refused by submit()).
    expect(rt.click(new FakeEl("a")).stopped).toBe(false);
    expect(rt.click(new FakeEl("button")).stopped).toBe(false);
    const tab = new FakeEl("button");
    tab.form = new FakeEl("form");
    tab.setAttribute("type", "button");
    expect(rt.click(tab).stopped).toBe(false);
    expect(rt.busyHint()).toBeNull();
    // Marked sends: swallowed, with the hint.
    const act = new FakeEl("button");
    act.setAttribute("data-action", "go");
    const r = rt.click(act);
    expect(r.prevented && r.stopped).toBe(true);
    expect(rt.busyHint()).not.toBeNull();
    const formSend = new FakeEl("button");
    formSend.form = new FakeEl("form");
    expect(rt.click(formSend).stopped).toBe(true);
    expect(rt.fire("submit", new FakeEl("form"))).toBe(true);
  });

  it("dims only controls known to send, not every button or link", () => {
    const rt = loadRuntime();
    rt.win.submit("go", { pending: "Going…" });
    const css = rt.head.children.find((e) => e.id === "canvas-pending-style")?.textContent ?? "";
    expect(css).toContain("[data-action],[data-submit]");
    expect(css).not.toMatch(/:is\(button,input,textarea,select,a,/);
    expect(css).not.toMatch(/:is\(button,\[role=button\],\[data-action\]\)/);
  });

  it("canvas.pending_clear from the parent unlocks the page", () => {
    const rt = loadRuntime();
    rt.win.submit("one", { pending: "One…" });
    rt.message({ type: "canvas.pending_clear" });
    expect(rt.overlay()).toBeNull();
    expect(rt.html.hasAttribute("data-canvas-pending")).toBe(false);
    expect(rt.click(new FakeEl("button")).stopped).toBe(false);
    rt.win.submit("two");
    expect(rt.submits()).toHaveLength(2);
  });

  it("sends the shown pending text to the parent with the submit (a page opened mid-turn re-shows it)", () => {
    const rt = loadRuntime();
    rt.win.submit("go", { pending: "  Building   the form… " });
    expect(rt.submits()[0].pending).toBe("Building the form…");
    const rt2 = loadRuntime();
    rt2.win.submit("go");
    expect(rt2.submits()[0].pending).toBe("Sent · working…");
  });

  it("canvas.pending_show (page opened mid-turn) locks the page with the text; an existing lock stays", () => {
    const rt = loadRuntime();
    rt.message({ type: "canvas.pending_show", text: "Building…" });
    expect(rt.overlay()?.lastChild?.textContent).toBe("Building…");
    expect(rt.html.hasAttribute("data-canvas-pending")).toBe(true);
    rt.win.submit("blocked");
    expect(rt.submits()).toHaveLength(0);
    rt.message({ type: "canvas.pending_show", text: "Other…" });
    expect(rt.overlay()?.lastChild?.textContent).toBe("Building…");
    rt.message({ type: "canvas.pending_clear" });
    expect(rt.overlay()).toBeNull();
  });

  it("submitForm takes { pending } and anchors at the form's submit button", () => {
    const rt = loadRuntime();
    const form: any = new FakeEl("form");
    const sendBtn = new FakeEl("button");
    form.__entries = { text: "hi" };
    form.querySelector = () => sendBtn;
    rt.win.submitForm(form, "reply", { pending: "Reading your reply…" });
    expect(rt.submits()[0].payload).toMatchObject({ action: "reply", form_data: { text: "hi" } });
    expect(rt.overlay()?.lastChild?.textContent).toBe("Reading your reply…");
    expect(sendBtn.hasAttribute("data-canvas-pending-anchor")).toBe(true);
  });

  it("submitForm reads data-pending from the form when no opts are given", () => {
    const rt = loadRuntime();
    const form: any = new FakeEl("form");
    form.setAttribute("data-pending", "Saving the config…");
    rt.win.submitForm(form, "save");
    expect(rt.overlay()?.lastChild?.textContent).toBe("Saving the config…");
  });

  it("never grows: a text that does not fit leaves only the spinner (text kept as label)", () => {
    const rt = loadRuntime();
    const origCreate = rt.win.document.createElement;
    rt.win.document.createElement = (t: string) => {
      const e = origCreate(t);
      e.scrollWidth = 400; // the text needs 400px, the button is 160
      return e;
    };
    rt.win.submit("x", { pending: "A much longer text than the button…", anchor: new FakeEl("button") });
    const el = rt.overlay();
    expect(el?.style.width).toBe("160px");
    expect(el?.hasAttribute("data-spinner-only")).toBe(true);
    expect(el?.getAttribute("aria-label")).toBe("A much longer text than the button…");
  });
});

describe("runtime.js submit label", () => {
  it("an icon-only button is labelled by its aria-label, not the action name", () => {
    const rt = loadRuntime();
    const icon = new FakeEl("button");
    icon.setAttribute("aria-label", "Add");
    rt.click(icon);
    rt.win.submit("test_icon", { pending: "Adding…" });
    expect(rt.submits()[0].payload.label).toBe("Add");
  });
});

describe("pending text wiring", () => {
  it("pendingClearMessage targets main or a box", () => {
    expect(pendingClearMessage()).toEqual({ type: "canvas.pending_clear" });
    expect(pendingClearMessage("left")).toEqual({ type: "canvas.pending_clear", box: "left" });
    expect(pendingShowMessage("Saving…")).toEqual({ type: "canvas.pending_show", text: "Saving…" });
    expect(pendingShowMessage("Saving…", "left")).toEqual({ type: "canvas.pending_show", text: "Saving…", box: "left" });
  });

  it("the prompt asks the agent for a pending text on every submit", () => {
    expect(CANVAS_SYSTEM_PROMPT).toContain("PENDING TEXT");
    expect(CANVAS_SYSTEM_PROMPT).toContain("SHORTER than the");
    expect(CANVAS_SYSTEM_PROMPT).toContain("it never grows");
    expect(CANVAS_SYSTEM_PROMPT).toContain("{ pending: 'Building…' }");
  });
});
