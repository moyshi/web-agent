/**
 * Terminal boxes in public/canvas/runtime.js: polling GET /api/canvas/shell.
 *  - a shell that does not exist (404) is asked a few times, then no more;
 *    the status stays "missing"
 *  - a non-JSON answer (proxy / HTML error page) shows "error" and retries
 */

import fs from "fs";
import path from "path";
import vm from "vm";
import { describe, expect, it, vi, afterEach } from "vitest";

afterEach(() => vi.useRealTimers());

function fakeEl(tag: string, attrs: Record<string, string> = {}) {
  const a = { ...attrs };
  const el: any = {
    tagName: tag,
    style: {},
    children: [] as any[],
    isConnected: true,
    getAttribute: (n: string) => (n in a ? a[n] : null),
    setAttribute: (n: string, v: string) => void (a[n] = String(v)),
    removeAttribute: (n: string) => void delete a[n],
    hasAttribute: (n: string) => n in a,
    appendChild: (c: any) => {
      el.children.push(c);
      c.parentNode = el;
    },
    removeChild: (c: any) => void el.children.splice(el.children.indexOf(c), 1),
    attrs: a,
  };
  return el;
}

function loadShellRuntime(answer: () => Promise<{ ok: boolean; status: number; text: string }>) {
  const box = fakeEl("div", { "data-canvas-shell": "abc" });
  const fetch = vi.fn(async () => {
    const r = await answer();
    return { ok: r.ok, status: r.status, text: async () => r.text };
  });
  class Terminal {
    loadAddon() {}
    open() {}
    write() {}
    dispose() {}
  }
  class FitAddon {
    fit() {}
  }
  const sandbox: any = {
    __sessionId: "s",
    __serverOrigin: "",
    CanvasTerminal: { Terminal, FitAddon },
    parent: { postMessage() {} },
    addEventListener() {},
    location: { origin: "http://x" },
    fetch,
    getComputedStyle: () => ({
      position: "relative",
      paddingTop: "0px",
      paddingRight: "0px",
      paddingBottom: "0px",
      paddingLeft: "0px",
      color: "",
      getPropertyValue: () => "",
    }),
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: (sel: string) => (sel === "[data-canvas-shell]" ? [box] : []),
      createElement: (t: string) => fakeEl(t),
      addEventListener() {},
      head: fakeEl("head"),
      body: fakeEl("body"),
      documentElement: fakeEl("html"),
      readyState: "complete",
    },
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout,
    clearTimeout,
    Promise,
    WeakMap,
    MutationObserver: class {
      observe() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (f: Function) => setTimeout(f, 0),
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  const src = fs.readFileSync(path.join(process.cwd(), "public", "canvas", "runtime.js"), "utf8");
  vm.runInContext(src, vm.createContext(sandbox));
  return { box, fetch, canvas: sandbox.canvas };
}

describe("runtime.js terminal box polling", () => {
  it("a shell that never exists: asked 5 times, then the box stops polling ('missing' stays)", async () => {
    vi.useFakeTimers();
    const { box, fetch, canvas } = loadShellRuntime(async () => ({
      ok: false,
      status: 404,
      text: JSON.stringify({ error: "No background shell abc" }),
    }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(box.attrs["data-shell-status"]).toBe("missing");
    expect(canvas.shell("abc")).toEqual({ status: "missing", description: "No background shell abc" });
  });

  it("a non-JSON answer shows 'error' and keeps asking; a good answer then wins", async () => {
    vi.useFakeTimers();
    let n = 0;
    const { box, fetch } = loadShellRuntime(async () =>
      ++n < 3
        ? { ok: false, status: 502, text: "<html>Bad gateway</html>" }
        : { ok: true, status: 200, text: JSON.stringify({ status: "completed", next: 0, size: 0, description: "x" }) }
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(box.attrs["data-shell-status"]).toBe("error");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(box.attrs["data-shell-status"]).toBe("completed");
  });
});
