/**
 * App shortcuts typed inside the canvas iframe: Ctrl/⌘+B (Sessions panel)
 * and Ctrl/⌘+Alt+B (Activity panel). runtime.js passes them up as
 * canvas.shortcut; the app replays them as a keydown on its own window,
 * where the existing handlers (isSidebarToggleKey / isActivityToggleKey) see them.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canvasShortcutEvent } from "@/app/session/[id]/hooks/use-canvas-bridge";
import { isActivityToggleKey, isSidebarToggleKey } from "@/lib/session-sidebar";

function loadRuntime() {
  const winListeners: Record<string, Function[]> = {};
  const posted: any[] = [];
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
    addEventListener: noop,
  };
  const sandbox: any = {
    __sessionId: "s",
    parent: { postMessage: (m: unknown) => posted.push(m) },
    document: doc,
    addEventListener: (t: string, f: Function) => (winListeners[t] ||= []).push(f),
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
  const keydown = (e: any) => (winListeners.keydown ?? []).forEach((f) => f(e));
  return { sandbox, keydown, posted };
}

function key(extra: Record<string, unknown> = {}) {
  return {
    key: "b",
    code: "KeyB",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    target: null,
    prevented: false,
    preventDefault() { this.prevented = true; },
    ...extra,
  };
}

const shortcuts = (posted: any[]) => posted.filter((m) => m && m.type === "canvas.shortcut");

describe("canvas → app shortcuts (runtime.js)", () => {
  it("Ctrl+B is passed up to the app and kept from the page", () => {
    const { keydown, posted } = loadRuntime();
    const e = key({ ctrlKey: true });
    keydown(e);
    expect(e.prevented).toBe(true);
    expect(shortcuts(posted)).toEqual([{ type: "canvas.shortcut", key: "b", code: "KeyB", ctrlKey: true, metaKey: false, altKey: false }]);
  });

  it("Ctrl+Alt+B and ⌘⌥B (macOS key '∫') are passed up with Alt", () => {
    const { keydown, posted } = loadRuntime();
    keydown(key({ ctrlKey: true, altKey: true }));
    keydown(key({ metaKey: true, altKey: true, key: "∫" }));
    expect(shortcuts(posted).map((m) => [m.ctrlKey, m.metaKey, m.altKey])).toEqual([
      [true, false, true],
      [false, true, true],
    ]);
  });

  it("other keys stay in the page", () => {
    const { sandbox } = loadRuntime();
    const match = (e: any) => sandbox.__canvasAppShortcut(e);
    expect(match(key())).toBeNull(); // plain b
    expect(match(key({ ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(match(key({ ctrlKey: true, key: "c", code: "KeyC" }))).toBeNull();
    expect(match(key({ altKey: true }))).toBeNull();
  });
});

describe("canvas.shortcut → app window keydown", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("replays Ctrl+B for the Sessions panel and Ctrl+Alt+B for the Activity panel", () => {
    vi.stubGlobal("KeyboardEvent", class {
      constructor(public type: string, init: Record<string, unknown>) { Object.assign(this, init); }
    });
    const sidebar = canvasShortcutEvent({ ctrlKey: true, metaKey: false, altKey: false });
    expect(isSidebarToggleKey(sidebar)).toBe(true);
    expect(isActivityToggleKey(sidebar)).toBe(false);
    const activity = canvasShortcutEvent({ ctrlKey: false, metaKey: true, altKey: true });
    expect(isActivityToggleKey(activity)).toBe(true);
    expect(isSidebarToggleKey(activity)).toBe(false);
    expect(canvasShortcutEvent({ ctrlKey: "yes" }).ctrlKey).toBe(false);
  });
});
