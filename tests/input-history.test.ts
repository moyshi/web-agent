/**
 * Per-session text-box history:
 *   - the pure module (public/canvas/input-history.js via src/shared):
 *     add / dedupe / cap 100, and the ↑/↓ navigator (draft, caret rules);
 *   - history.json storage + GET/POST /api/sessions/<id>/history, removed
 *     with the session;
 *   - the canvas runtime: autocomplete off, ↑/↓ keys, sends recorded;
 *   - canvas documents load input-history.js before runtime.js.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inputHistory, MAX_HISTORY_ENTRIES, type HistoryNavState } from "@/shared/input-history";
import { appendInputHistory, historyFilePath, readInputHistory } from "@/agent/input-history-store";
import { sessionCanvasRoot } from "@/agent/canvas-files";
import { defaultEngine } from "@/agent/engine";
import { defaultSessionManager } from "@/agent/session-store";
import { defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import { GET as getHistory, POST as postHistory } from "@/app/api/sessions/[sessionId]/history/route";
import { buildIframeDocument } from "@/renderer/iframe-document";
import { buildWelcomeSlideHtml } from "@/agent/welcome-slide";

const { addEntry, addEntries, normalizeList, navigate, initialState, isNavigationKey } = inputHistory;

describe("list operations", () => {
  it("adds trimmed text, skips empty and a repeat of the newest", () => {
    let list: string[] = [];
    list = addEntry(list, "  hello \n");
    expect(list).toEqual(["hello"]);
    expect(addEntry(list, "   ")).toBe(list);
    expect(addEntry(list, "hello")).toBe(list);
    list = addEntry(list, "world");
    list = addEntry(list, "hello"); // not the newest any more: added again
    expect(list).toEqual(["hello", "world", "hello"]);
  });

  it("keeps the last 100", () => {
    let list: string[] = [];
    for (let i = 0; i < 130; i++) list = addEntry(list, `m${i}`);
    expect(MAX_HISTORY_ENTRIES).toBe(100);
    expect(list).toHaveLength(100);
    expect(list[0]).toBe("m30");
    expect(list[99]).toBe("m129");
  });

  it("does not mutate its input; addEntries keeps send order", () => {
    const list = ["a"];
    const next = addEntries(list, ["b", "", "b", "c"]);
    expect(list).toEqual(["a"]);
    expect(next).toEqual(["a", "b", "c"]);
  });

  it("normalizeList cleans untrusted JSON", () => {
    expect(normalizeList({ entries: ["a", 3, " ", "a", " b "] })).toEqual(["a", "b"]);
    expect(normalizeList(["x"])).toEqual(["x"]);
    expect(normalizeList(null)).toEqual([]);
    expect(normalizeList({ entries: "nope" })).toEqual([]);
  });
});

describe("navigator", () => {
  const entries = ["first", "second\nline", "third"];
  const input = (value: string, caret = value.length) => ({ value, selectionStart: caret, selectionEnd: caret, multiline: false });
  const area = (value: string, caret = value.length) => ({ value, selectionStart: caret, selectionEnd: caret, multiline: true });

  /** Presses keys in a field, feeding each result back like the DOM would. */
  function press(start: string, keys: ("up" | "down")[], multiline = true, list = entries) {
    let st: HistoryNavState = initialState();
    let value = start;
    const handled: boolean[] = [];
    for (const k of keys) {
      const r = navigate(st, list, k, multiline ? area(value) : input(value));
      st = r.state;
      if (r.handled) value = r.value;
      handled.push(r.handled);
    }
    return { value, handled, state: st };
  }

  it("↑ walks older from the newest and stays at the oldest", () => {
    expect(press("", ["up"]).value).toBe("third");
    expect(press("", ["up", "up"]).value).toBe("second\nline");
    const r = press("", ["up", "up", "up", "up"]);
    expect(r.value).toBe("first");
    expect(r.handled).toEqual([true, true, true, true]);
  });

  it("↓ goes newer, and past the newest the unsent draft comes back", () => {
    // single-line: ↑ works with text in the field (caret anywhere)
    const r = press("my draft", ["up", "up", "down", "down"], false);
    expect(r.value).toBe("my draft");
    expect(r.state.index).toBe(-1);
    expect(press("my draft", ["up", "up", "down"], false).value).toBe("third");
  });

  it("↓ without navigating is a normal caret move", () => {
    expect(press("", ["down"]).handled).toEqual([false]);
  });

  it("textarea with text: ↑ only with the caret on the first line", () => {
    const st = initialState();
    expect(navigate(st, entries, "up", area("a\nb", 3)).handled).toBe(false); // caret on line 2
    const r = navigate(st, entries, "up", area("a\nb", 1)); // caret on line 1
    expect(r.handled).toBe(true);
    expect(r.value).toBe("third");
    expect(r.state.draft).toBe("a\nb");
  });

  it("an unedited multi-line entry: ↑ keeps going whatever the caret", () => {
    let r = navigate(initialState(), entries, "up", area(""));
    r = navigate(r.state, entries, "up", area(r.value)); // "second\nline", caret at end (line 2)
    expect(r.value).toBe("second\nline");
    r = navigate(r.state, entries, "up", area(r.value));
    expect(r.handled).toBe(true);
    expect(r.value).toBe("first");
  });

  it("an edited recalled entry is the user's text again", () => {
    let r = navigate(initialState(), entries, "up", area(""));
    expect(r.value).toBe("third");
    // the user edits it, caret at end of a one-line value → first line → starts over from the newest
    r = navigate(r.state, entries, "up", area("third!"));
    expect(r.handled).toBe(true);
    expect(r.value).toBe("third");
    expect(r.state.draft).toBe("third!");
    // edited multi-line, caret on line 2: not ours
    let s = navigate(initialState(), entries, "up", area(""));
    s = navigate(s.state, entries, "up", area(s.value));
    const edited = navigate(s.state, entries, "up", area("second\nline?"));
    expect(edited.handled).toBe(false);
    expect(edited.state.index).toBe(-1);
    // and ↓ after an edit does nothing
    expect(navigate(s.state, entries, "down", area("second\nline?")).handled).toBe(false);
  });

  it("uses the snapshot taken when ↑ started (a refetch mid-way changes nothing)", () => {
    const r1 = navigate(initialState(), ["a", "b"], "up", input(""));
    const r2 = navigate(r1.state, ["a", "b", "c", "d"], "up", input(r1.value));
    expect(r2.value).toBe("a");
  });

  it("empty history: nothing handled", () => {
    expect(navigate(initialState(), [], "up", input("")).handled).toBe(false);
  });

  it("isNavigationKey: plain arrows only, never with modifiers or during IME", () => {
    expect(isNavigationKey({ key: "ArrowUp" })).toBe(true);
    expect(isNavigationKey({ key: "ArrowDown" })).toBe(true);
    expect(isNavigationKey({ key: "ArrowLeft" })).toBe(false);
    for (const mod of ["altKey", "ctrlKey", "metaKey", "shiftKey", "isComposing"]) {
      expect(isNavigationKey({ key: "ArrowUp", [mod]: true })).toBe(false);
    }
    expect(isNavigationKey({ key: "ArrowUp", keyCode: 229 })).toBe(false);
  });
});

// ------------------------------------------------------------ storage + route

const workspaces: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const ws of workspaces.splice(0)) {
    defaultCanvasWatcherManager.stop(ws);
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

function tempWorkspace(): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "wa-history-"));
  workspaces.push(ws);
  return ws;
}

describe("history.json", () => {
  it("lives in the session's canvas folder (one level above the agent dirs)", () => {
    const ws = tempWorkspace();
    expect(historyFilePath(ws, "abc")).toBe(path.join(sessionCanvasRoot(ws, "abc"), "history.json"));
  });

  it("appends, dedupes, and writes only on change", async () => {
    const ws = tempWorkspace();
    expect(readInputHistory(ws, "s1")).toEqual([]);
    expect(await appendInputHistory(ws, "s1", [" one ", "two"])).toEqual(["one", "two"]);
    const file = historyFilePath(ws, "s1");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ entries: ["one", "two"] });
    fs.utimesSync(file, new Date(0), new Date(0));
    expect(await appendInputHistory(ws, "s1", ["two", ""])).toEqual(["one", "two"]);
    expect(fs.statSync(file).mtimeMs).toBe(0); // not rewritten (still the epoch stamp)
    // another session is another list
    expect(readInputHistory(ws, "s2")).toEqual([]);
  });

  it("concurrent appends all land, in order, capped at 100", async () => {
    const ws = tempWorkspace();
    await Promise.all(Array.from({ length: 120 }, (_, i) => appendInputHistory(ws, "s1", [`m${i}`])));
    const list = readInputHistory(ws, "s1");
    expect(list).toHaveLength(100);
    expect(list[0]).toBe("m20");
    expect(list[99]).toBe("m119");
  });

  it("a broken file reads as empty and is replaced on the next send", async () => {
    const ws = tempWorkspace();
    const file = historyFilePath(ws, "s1");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{not json");
    expect(readInputHistory(ws, "s1")).toEqual([]);
    expect(await appendInputHistory(ws, "s1", ["x"])).toEqual(["x"]);
  });
});

const loopback = (url: string, init: RequestInit = {}) =>
  new Request(`http://127.0.0.1:3000${url}`, { ...init, headers: { host: "127.0.0.1:3000", ...(init.headers ?? {}) } });

describe("GET/POST /api/sessions/<id>/history", () => {
  const params = (sid: string) => ({ params: Promise.resolve({ sessionId: sid }) });
  const get = (sid: string, headers: Record<string, string> = {}) =>
    getHistory(loopback(`/api/sessions/${sid}/history`, { headers }), params(sid));
  const post = (sid: string, body: unknown) =>
    postHistory(
      loopback(`/api/sessions/${sid}/history`, {
        method: "POST",
        body: typeof body === "string" ? body : JSON.stringify(body),
        headers: { "content-type": "application/json" },
      }),
      params(sid)
    );

  it("records texts and lists them, oldest first", async () => {
    const s = defaultSessionManager.createSession({ workspacePath: tempWorkspace() });
    expect(await (await get(s.sessionId)).json()).toEqual({ entries: [] });
    expect(await (await post(s.sessionId, { texts: ["a", " b "] })).json()).toEqual({ entries: ["a", "b"] });
    expect(await (await post(s.sessionId, { text: "b" })).json()).toEqual({ entries: ["a", "b"] });
    expect(await (await get(s.sessionId)).json()).toEqual({ entries: ["a", "b"] });
    expect(fs.existsSync(historyFilePath(s.workspacePath, s.sessionId))).toBe(true);
  });

  it("unknown session 404, bad body 400, other origin 403", async () => {
    expect((await get("nope-unknown")).status).toBe(404);
    expect((await post("nope-unknown", { texts: ["x"] })).status).toBe(404);
    const s = defaultSessionManager.createSession({ workspacePath: tempWorkspace() });
    expect((await post(s.sessionId, "{bad")).status).toBe(400);
    expect((await post(s.sessionId, { texts: [1] })).status).toBe(400);
    expect((await post(s.sessionId, { nothing: true })).status).toBe(400);
    expect((await post(s.sessionId, { texts: Array(21).fill("x") })).status).toBe(400);
    expect((await get(s.sessionId, { origin: "http://evil.example" })).status).toBe(403);
  });

  it("deleting the session removes its history.json", async () => {
    const s = defaultSessionManager.createSession({ workspacePath: tempWorkspace() });
    await post(s.sessionId, { texts: ["remember me"] });
    const file = historyFilePath(s.workspacePath, s.sessionId);
    expect(fs.existsSync(file)).toBe(true);
    vi.spyOn(defaultEngine.runner, "deleteSessionById").mockResolvedValue();
    await defaultEngine.deleteSession(s.sessionId);
    expect(fs.existsSync(file)).toBe(false);
  });
});

// --------------------------------------------------------------- canvas runtime

type Listener = (e: any) => void;

function fakeField(tag: "TEXTAREA" | "INPUT", attrs: Record<string, string> = {}, value = "") {
  const a: Record<string, string> = { ...attrs };
  const el: any = {
    nodeType: 1,
    tagName: tag,
    value,
    selectionStart: value.length,
    selectionEnd: value.length,
    readOnly: false,
    disabled: false,
    isConnected: true,
    form: null,
    name: a.name ?? "",
    getAttribute: (k: string) => (k in a ? a[k] : null),
    hasAttribute: (k: string) => k in a,
    setAttribute: (k: string, v: string) => {
      a[k] = v;
    },
    attrs: a,
    closest: () => null,
    setSelectionRange(s: number, e: number) {
      this.selectionStart = s;
      this.selectionEnd = e;
    },
    dispatchEvent() {
      return true;
    },
    getBoundingClientRect: () => ({ left: 1, top: 1, width: 100, height: 20 }),
  };
  return el;
}

function loadRuntime(initialEntries: string[] = []) {
  const docListeners: Record<string, Listener[]> = {};
  const winListeners: Record<string, Listener[]> = {};
  const noop = () => {};
  const fetches: { url: string; init?: any }[] = [];
  const doc: any = {
    head: { appendChild: noop },
    body: { appendChild: noop, nodeType: 1, querySelectorAll: () => [] },
    documentElement: { setAttribute: noop, removeAttribute: noop },
    readyState: "complete",
    createElement: () => ({ setAttribute: noop, removeAttribute: noop, style: {}, lastChild: {}, parentNode: null }),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (t: string, f: Listener) => (docListeners[t] ||= []).push(f),
  };
  const sandbox: any = {
    requestAnimationFrame: (f: () => void) => setTimeout(f, 0),
    __sessionId: "sess-1",
    parent: { postMessage: noop },
    document: doc,
    addEventListener: (t: string, f: Listener) => (winListeners[t] ||= []).push(f),
    removeEventListener: noop,
    location: { origin: "http://x", pathname: "/session/sess-1", search: "" },
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout,
    clearTimeout,
    Date,
    Promise,
    JSON,
    Event: class {
      constructor(public type: string) {}
    },
    HTMLTextAreaElement: function () {},
    HTMLInputElement: function () {},
    MutationObserver: class {
      observe() {}
    },
    ResizeObserver: class {
      observe() {}
    },
    fetch: (url: string, init?: any) => {
      fetches.push({ url, init });
      const entries = init?.method === "POST" ? null : initialEntries;
      return Promise.resolve({ ok: true, json: () => Promise.resolve(entries ? { entries } : null) });
    },
  };
  sandbox.window = sandbox;
  sandbox.parent = { postMessage: noop };
  const ctx = vm.createContext(sandbox);
  for (const file of ["input-history.js", "runtime.js"]) {
    vm.runInContext(fs.readFileSync(path.join(process.cwd(), "public", "canvas", file), "utf8"), ctx);
  }
  const fire = (map: Record<string, Listener[]>, t: string, e: any) => (map[t] ?? []).forEach((f) => f(e));
  return {
    sandbox,
    fetches,
    doc: (t: string, e: any) => fire(docListeners, t, e),
    win: (t: string, e: any) => fire(winListeners, t, e),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function arrow(target: any, key: "ArrowUp" | "ArrowDown", extra: Record<string, unknown> = {}) {
  return {
    key,
    target,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    defaultPrevented: false,
    prevented: false,
    preventDefault() {
      this.prevented = true;
      this.defaultPrevented = true;
    },
    ...extra,
  };
}

describe("canvas runtime", () => {
  it("loads the session's list and recalls it with ↑/↓ (draft back at the end)", async () => {
    const rt = loadRuntime(["older", "newer"]);
    rt.win("DOMContentLoaded", {});
    await flush();
    expect(rt.fetches[0].url).toBe("/api/sessions/sess-1/history");
    const box = fakeField("TEXTAREA", { name: "text" }, "");
    const up = arrow(box, "ArrowUp");
    rt.doc("keydown", up);
    expect(up.prevented).toBe(true);
    expect(box.value).toBe("newer");
    expect(box.selectionStart).toBe(5);
    rt.doc("keydown", arrow(box, "ArrowUp"));
    expect(box.value).toBe("older");
    rt.doc("keydown", arrow(box, "ArrowDown"));
    rt.doc("keydown", arrow(box, "ArrowDown"));
    expect(box.value).toBe("");
  });

  it("leaves the key alone with a modifier, during IME, when the slide handled it, or while locked", async () => {
    const rt = loadRuntime(["x"]);
    rt.win("DOMContentLoaded", {});
    await flush();
    const box = fakeField("INPUT", { type: "text" });
    for (const extra of [{ shiftKey: true }, { isComposing: true }, { defaultPrevented: true }]) {
      rt.doc("keydown", arrow(box, "ArrowUp", extra));
      expect(box.value).toBe("");
    }
    rt.sandbox.__canvasShowPending(null, "Working…");
    const e = arrow(box, "ArrowUp");
    rt.doc("keydown", e);
    expect(e.prevented).toBe(false);
    expect(box.value).toBe("");
  });

  it("only text-like fields: not email/number/checkbox", async () => {
    const rt = loadRuntime(["x"]);
    rt.win("DOMContentLoaded", {});
    await flush();
    for (const type of ["email", "number", "checkbox"]) {
      const f = fakeField("INPUT", { type });
      rt.doc("keydown", arrow(f, "ArrowUp"));
      expect(f.value).toBe("");
    }
    const search = fakeField("INPUT", { type: "search" });
    rt.doc("keydown", arrow(search, "ArrowUp"));
    expect(search.value).toBe("x");
  });

  it("turns autocomplete off on focus unless the slide set it", () => {
    const rt = loadRuntime();
    const plain = fakeField("INPUT");
    const own = fakeField("TEXTAREA", { autocomplete: "on" });
    const email = fakeField("INPUT", { type: "email" });
    for (const f of [plain, own, email]) rt.doc("focusin", { target: f });
    expect(plain.attrs.autocomplete).toBe("off");
    expect(own.attrs.autocomplete).toBe("on");
    expect(email.attrs.autocomplete).toBeUndefined();
  });

  it("a submit records the typed text fields it sends", async () => {
    const rt = loadRuntime([]);
    rt.win("DOMContentLoaded", {});
    await flush();
    const box = fakeField("TEXTAREA", { name: "text" }, "  ship it  ");
    rt.doc("input", { target: box }); // typed
    const form: any = {
      elements: [box],
      querySelector: () => null,
      getAttribute: () => null,
    };
    rt.sandbox.FormData = class {
      forEach(fn: (v: string, k: string) => void) {
        fn(box.value, "text");
      }
    };
    rt.sandbox.submitForm(form, "reply");
    await flush();
    const postCall = rt.fetches.find((f) => f.init?.method === "POST");
    expect(postCall?.url).toBe("/api/sessions/sess-1/history");
    expect(JSON.parse(postCall!.init.body)).toEqual({ texts: ["  ship it  "] });
    expect(rt.sandbox.__canvasHistory()).toEqual(["ship it"]);
  });
});

describe("documents", () => {
  it("canvas documents load input-history.js right before runtime.js", () => {
    for (const mode of ["html", "tsx"] as const) {
      const doc = buildIframeDocument({ mode, html: "<p>x</p>", compiled: "", sessionId: "s" });
      expect(doc).toMatch(/<script src="\/canvas\/input-history\.js"><\/script>\s*<script src="\/canvas\/runtime\.js"><\/script>/);
    }
  });

  it("the welcome box has autocomplete off", () => {
    expect(buildWelcomeSlideHtml("model")).toMatch(/<textarea name="prompt" rows="3" autocomplete="off"/);
  });
});
