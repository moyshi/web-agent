import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { pageId, resetPageIdForTests } from "@/app/session/[id]/hooks/page-id";

/** One browser tab: its sessionStorage + its window listeners. */
function makeTab(store: Map<string, string>) {
  const listeners: Record<string, Array<(e: any) => void>> = {};
  const sessionStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  const win = {
    sessionStorage,
    addEventListener: (t: string, fn: (e: any) => void) => (listeners[t] ??= []).push(fn),
  };
  const fire = (t: string, e: any = {}) => (listeners[t] ?? []).forEach((fn) => fn(e));
  return { win, store, fire };
}

/** Loads the page in `tab` (fresh module state) and returns its id. */
function load(tab: ReturnType<typeof makeTab>): string {
  (globalThis as any).window = tab.win;
  resetPageIdForTests();
  return pageId();
}

describe("pageId: reload keeps it, duplicate tab gets a new one", () => {
  const saved = (globalThis as any).window;
  beforeEach(() => resetPageIdForTests());
  afterEach(() => {
    (globalThis as any).window = saved;
    resetPageIdForTests();
  });

  it("is stable within one page load", () => {
    const tab = makeTab(new Map());
    const id = load(tab);
    expect(pageId()).toBe(id);
  });

  it("a reload (pagehide → new load in the same tab) keeps the id", () => {
    const tab = makeTab(new Map());
    const id = load(tab);
    tab.fire("pagehide");
    const tab2 = makeTab(tab.store); // same sessionStorage, new page
    expect(load(tab2)).toBe(id);
  });

  it("a duplicated tab (sessionStorage copied while open) gets a new id", () => {
    const tab = makeTab(new Map());
    const id = load(tab);
    const copy = makeTab(new Map(tab.store)); // Chrome copies sessionStorage now
    expect(load(copy)).not.toBe(id);
  });

  it("back from bfcache hides the id again from later copies", () => {
    const tab = makeTab(new Map());
    const id = load(tab);
    tab.fire("pagehide", { persisted: true });
    tab.fire("pageshow", { persisted: true });
    const copy = makeTab(new Map(tab.store));
    expect(load(copy)).not.toBe(id);
  });
});
