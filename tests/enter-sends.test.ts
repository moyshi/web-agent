/**
 * Canvas text boxes (public/canvas/runtime.js): in a <textarea> inside a
 * form, Enter sends the form and Shift+Enter is a new line. Opt-out with
 * data-enter="newline"; IME composition and a slide's own preventDefault win.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

function loadRuntime() {
  const docListeners: Record<string, Function[]> = {};
  const noop = () => {};
  const doc: any = {
    head: { appendChild: noop },
    body: { appendChild: noop },
    documentElement: { setAttribute: noop, removeAttribute: noop },
    readyState: "complete",
    createElement: () => ({ setAttribute: noop, style: {} }),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (t: string, f: Function) => (docListeners[t] ||= []).push(f),
  };
  const sandbox: any = {
    __sessionId: "s",
    parent: { postMessage: noop },
    document: doc,
    addEventListener: noop,
    removeEventListener: noop,
    location: { origin: "http://x", pathname: "/session/s", search: "" },
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout,
    clearTimeout,
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
  };
  sandbox.window = sandbox;
  const src = fs.readFileSync(path.join(process.cwd(), "public", "canvas", "runtime.js"), "utf8");
  vm.runInContext(src, vm.createContext(sandbox));
  const keydown = (e: any) => (docListeners.keydown ?? []).forEach((f) => f(e));
  return { sandbox, keydown };
}

function textarea(opts: { form?: boolean; optOut?: boolean; tag?: string } = {}) {
  const form = opts.form === false ? null : { submitted: 0, requestSubmit() { this.submitted++; } };
  return {
    tagName: opts.tag ?? "TEXTAREA",
    form,
    closest: (sel: string) => (opts.optOut && sel === '[data-enter="newline"]' ? {} : null),
  };
}

function key(target: any, extra: Record<string, unknown> = {}) {
  return {
    key: "Enter",
    target,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    keyCode: 13,
    defaultPrevented: false,
    prevented: false,
    preventDefault() { this.prevented = true; this.defaultPrevented = true; },
    ...extra,
  };
}

describe("Enter sends, Shift+Enter new line (canvas textareas)", () => {
  it("Enter in a textarea inside a form submits the form", () => {
    const { keydown } = loadRuntime();
    const t = textarea();
    const e = key(t);
    keydown(e);
    expect(e.prevented).toBe(true);
    expect(t.form!.submitted).toBe(1);
  });

  it("Shift+Enter keeps the new line", () => {
    const { keydown } = loadRuntime();
    const t = textarea();
    const e = key(t, { shiftKey: true });
    keydown(e);
    expect(e.prevented).toBe(false);
    expect(t.form!.submitted).toBe(0);
  });

  it("leaves IME composition, opt-out, no form, inputs and handled keys alone", () => {
    const { sandbox } = loadRuntime();
    const sends = (e: any) => sandbox.__canvasEnterSends(e);
    expect(sends(key(textarea(), { isComposing: true }))).toBe(false);
    expect(sends(key(textarea(), { keyCode: 229 }))).toBe(false);
    expect(sends(key(textarea({ optOut: true })))).toBe(false);
    expect(sends(key(textarea({ form: false })))).toBe(false);
    expect(sends(key(textarea({ tag: "INPUT" })))).toBe(false);
    expect(sends(key(textarea(), { defaultPrevented: true }))).toBe(false);
    expect(sends(key(textarea(), { altKey: true }))).toBe(false);
    expect(sends(key(textarea(), { key: "a" }))).toBe(false);
  });
});
