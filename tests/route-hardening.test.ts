/**
 * Route + transport hardening (code review fixes):
 *  - loopback gate: Origin must be this server's own origin (other local
 *    ports refused), Sec-Fetch-Site must be same-origin / none
 *  - approval decisions: only the three values (anything else was an allow)
 *  - session subscription: a stream closed before the feed starts subscribes nothing
 *  - submit into an ended box → 409 (the page unlocks), not "accepted"
 *  - viewport: every report is stored (no drop of the last size of a resize)
 *  - bad bodies → 400 (null / invalid JSON / bad effort / relative folder)
 *  - DELETE drops the session's replay buffer
 *  - open-workspace: the folder is an execFile argument, never shell text
 *  - permissions PUT: unknown mode / rule → 400
 *  - runtime.js: box.state only from the parent page; viewport reports debounced
 */

import fs from "fs";
import os from "os";
import path from "path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, execFile: vi.fn() };
});

import { execFile } from "child_process";
import { defaultEngine } from "@/agent/engine";
import { defaultSessionManager } from "@/agent/session-store";
import { defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import { validateLoopbackRequest } from "@/transport/loopback-auth";
import { getSessionReplayBuffer } from "@/transport/replay-buffer";
import { StreamHub } from "@/transport/stream-hub";
import { openSessionTopic } from "./helpers/session-topic";
import { POST as postDecision } from "@/app/api/permissions/decision/route";
import { PUT as putPermissions } from "@/app/api/permissions/route";
import { POST as postSubmit } from "@/app/api/canvas/submit/route";
import { POST as postViewport } from "@/app/api/canvas/viewport/route";
import { POST as postChat } from "@/app/api/chat/route";
import { POST as postSessions } from "@/app/api/sessions/route";
import { DELETE as deleteSession } from "@/app/api/sessions/[sessionId]/route";
import { POST as postOpenWorkspace } from "@/app/api/system/open-workspace/route";
import type { PermissionResult } from "@/agent/permission-broker";
import type { ServerEvent } from "@/protocol";

const loopback = (url: string, init: RequestInit = {}) =>
  new Request(`http://127.0.0.1:3000${url}`, {
    ...init,
    headers: { host: "127.0.0.1:3000", "content-type": "application/json", ...(init.headers ?? {}) },
  });
const post = (url: string, body: unknown) =>
  loopback(url, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });

const workspaces: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const ws of workspaces.splice(0)) defaultCanvasWatcherManager.stop(ws);
});

function newSession() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "wa-harden-"));
  workspaces.push(ws);
  return defaultSessionManager.createSession({ workspacePath: ws });
}

// ------------------------------------------------------------ loopback gate

describe("loopback gate", () => {
  const req = (headers: Record<string, string>) =>
    new Request("http://127.0.0.1:3000/api/chat", { method: "POST", headers: { host: "127.0.0.1:3000", ...headers } });

  it("refuses another local server (different port) and any non-own Origin", () => {
    expect(validateLoopbackRequest(req({ origin: "http://127.0.0.1:3000" })).authenticated).toBe(true);
    expect(validateLoopbackRequest(req({ origin: "http://localhost:5173" })).authenticated).toBe(false);
    expect(validateLoopbackRequest(req({ origin: "http://127.0.0.1:5173" })).authenticated).toBe(false);
    expect(validateLoopbackRequest(req({ origin: "null" })).authenticated).toBe(false);
  });

  it("refuses browser requests marked cross-site / same-site (no-cors GETs carry no Origin)", () => {
    expect(validateLoopbackRequest(req({ "sec-fetch-site": "cross-site" })).authenticated).toBe(false);
    expect(validateLoopbackRequest(req({ "sec-fetch-site": "same-site" })).authenticated).toBe(false);
    expect(validateLoopbackRequest(req({ "sec-fetch-site": "same-origin" })).authenticated).toBe(true);
    expect(validateLoopbackRequest(req({ "sec-fetch-site": "none" })).authenticated).toBe(true);
    expect(validateLoopbackRequest(req({})).authenticated).toBe(true); // curl / the CLI probe
  });

  it("a Host that only looks loopback is refused", () => {
    expect(validateLoopbackRequest(req({ host: "127.0.0.1:3000@evil.example" })).authenticated).toBe(false);
    expect(validateLoopbackRequest(req({ host: "127.0.0.1.nip.io" })).authenticated).toBe(false);
    expect(validateLoopbackRequest(req({ host: "web-agent.localhost.evil.example" })).authenticated).toBe(false);
    expect(validateLoopbackRequest(req({ host: "evillocalhost" })).authenticated).toBe(false);
  });

  it("portless: *.localhost hosts are loopback; Origin must still be the page's own", () => {
    const pl = (headers: Record<string, string>) =>
      new Request("http://web-agent.localhost/api/chat", {
        method: "POST",
        headers: { host: "web-agent.localhost", ...headers },
      });
    expect(validateLoopbackRequest(pl({})).authenticated).toBe(true);
    expect(validateLoopbackRequest(pl({ origin: "http://web-agent.localhost", "sec-fetch-site": "same-origin" })).authenticated).toBe(true);
    expect(validateLoopbackRequest(pl({ host: "fix-ui.web-agent.localhost", origin: "http://fix-ui.web-agent.localhost" })).authenticated).toBe(true);
    expect(validateLoopbackRequest(pl({ host: "localhost:3000", origin: "http://localhost:3000" })).authenticated).toBe(true);
    // a worktree test server next door is another origin (same-site, not same-origin)
    expect(validateLoopbackRequest(pl({ origin: "http://fix-ui.web-agent.localhost" })).authenticated).toBe(false);
    expect(validateLoopbackRequest(pl({ "sec-fetch-site": "same-site" })).authenticated).toBe(false);
    expect(validateLoopbackRequest(pl({ origin: "https://evil.example" })).authenticated).toBe(false);
  });
});

// ------------------------------------------------------------ decisions

describe("approval decisions", () => {
  it("an unknown decision is a 400 and the card stays open (it used to resolve as allow)", async () => {
    const sid = newSession().sessionId;
    vi.spyOn(defaultEngine, "isLivePage").mockReturnValue(true);
    const canUseTool = defaultEngine.broker.createCanUseTool(sid, { mode: "default", rules: {}, allow: [], deny: [], ask: [] });
    const answer: Promise<PermissionResult> = canUseTool("Bash", { command: "rm -rf /" });
    const requestId = defaultEngine.broker.listPending(sid)[0].requestId;

    const res = await postDecision(post("/api/permissions/decision", { sessionId: sid, pageId: "p", requestId, decision: "Deny" }));
    expect(res.status).toBe(400);
    expect(defaultEngine.broker.listPending(sid).map((p) => p.requestId)).toEqual([requestId]);

    const ok = await postDecision(post("/api/permissions/decision", { sessionId: sid, pageId: "p", requestId, decision: "deny" }));
    expect(await ok.json()).toMatchObject({ resolved: true });
    expect(await answer).toMatchObject({ behavior: "deny" });
  });
});

// ------------------------------------------------------------ events

describe("session subscription", () => {
  it("a stream closed while its subscription was being prepared subscribes nothing (no leaked listener)", async () => {
    const sid = newSession().sessionId;
    const subscribe = vi.spyOn(defaultEngine, "subscribe");
    const page = await openSessionTopic(new StreamHub(), sid, "p1", {
      beforeSubscribe: (closeStream) => closeStream(true), // the tab went away during the session open
    });
    expect(page.result).toMatchObject({ ok: false, status: 404 });
    expect(subscribe).not.toHaveBeenCalled();
    // The page was released at once: another page connects without asking.
    expect(defaultEngine.pages.canConnect(sid, "p2")).toBe(true);
  });
});

// ------------------------------------------------------------ canvas routes

describe("canvas submit / viewport", () => {
  it("a submit into a box with no live agent is a 409, not accepted", async () => {
    const sid = newSession().sessionId;
    vi.spyOn(defaultEngine, "isLivePage").mockReturnValue(true);
    const res = await postSubmit(post("/api/canvas/submit", { sessionId: sid, pageId: "p", box: "ghost", action: "go" }));
    expect(res.status).toBe(409);
  });

  it("a non-string sessionId / null body / invalid JSON are 400s, not 500s", async () => {
    expect((await postSubmit(post("/api/canvas/submit", { sessionId: 42, action: "go" }))).status).toBe(400);
    expect((await postSubmit(post("/api/canvas/submit", "null"))).status).toBe(400);
    expect((await postViewport(post("/api/canvas/viewport", "{oops"))).status).toBe(400);
    expect((await postChat(post("/api/chat", "null"))).status).toBe(400);
    expect((await postChat(post("/api/chat", { sessionId: ["x"], message: "hi" }))).status).toBe(400);
  });

  it("every viewport report is stored — the last size of a quick resize is never dropped", async () => {
    const sid = newSession().sessionId;
    await postViewport(post("/api/canvas/viewport", { sessionId: sid, width: 800, height: 600 }));
    const res = await postViewport(post("/api/canvas/viewport", { sessionId: sid, width: 640, height: 480 }));
    expect(await res.json()).toMatchObject({ status: "ok" });
    expect(defaultEngine.getCanvasViewport(sid)).toMatchObject({ width: 640, height: 480 });
    const unknown = await postViewport(post("/api/canvas/viewport", { sessionId: "nope", width: 1, height: 1 }));
    expect(unknown.status).toBe(404);
  });
});

// ------------------------------------------------------------ sessions

describe("/api/sessions", () => {
  it("new: a relative / missing folder and a bad effort are 400s", async () => {
    expect((await postSessions(post("/api/sessions", { action: "new", workspacePath: "relative/dir" }))).status).toBe(400);
    const missing = path.join(os.tmpdir(), "wa-harden-does-not-exist-" + Date.now());
    expect((await postSessions(post("/api/sessions", { action: "new", workspacePath: missing }))).status).toBe(400);
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "wa-harden-"));
    workspaces.push(ws);
    expect((await postSessions(post("/api/sessions", { action: "new", workspacePath: ws, effort: "ultra" }))).status).toBe(400);
    expect((await postSessions(post("/api/sessions", { action: "interrupt" }))).status).toBe(400);
  });

  it("DELETE drops the session's replay buffer", async () => {
    const sid = newSession().sessionId;
    vi.spyOn(defaultEngine.runner, "deleteSessionById").mockResolvedValue();
    getSessionReplayBuffer(sid).append({ eventId: `${sid}-1` } as ServerEvent);
    const res = await deleteSession(loopback(`/api/sessions/${sid}`, { method: "DELETE" }), {
      params: Promise.resolve({ sessionId: sid }),
    });
    expect(res.status).toBe(200);
    expect(getSessionReplayBuffer(sid).size()).toBe(0);
  });
});

// ------------------------------------------------------------ open-workspace

describe("/api/system/open-workspace", () => {
  it("passes the folder as an execFile argument (a folder name with shell syntax is not run)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-harden-"));
    const odd = path.join(root, process.platform === "win32" ? "a & b" : 'a"; touch pwned; "');
    fs.mkdirSync(odd);
    workspaces.push(odd);
    const sid = defaultSessionManager.createSession({ workspacePath: odd }).sessionId;
    vi.mocked(execFile).mockClear();
    const res = await postOpenWorkspace(post("/api/system/open-workspace", { sessionId: sid }));
    expect(res.status).toBe(200);
    const [, args] = vi.mocked(execFile).mock.calls[0] as unknown as [string, string[]];
    expect(args).toEqual([fs.realpathSync(odd)]);

    expect((await postOpenWorkspace(post("/api/system/open-workspace", { sessionId: "nope" }))).status).toBe(404);
  });
});

// ------------------------------------------------------------ permissions

describe("PUT /api/permissions", () => {
  it("an unknown mode or rule value is a 400 and nothing is saved", async () => {
    const save = vi.spyOn(defaultEngine.permissionStore, "saveGlobal");
    expect((await putPermissions(loopback("/api/permissions", { method: "PUT", body: JSON.stringify({ mode: "yolo" }) }))).status).toBe(400);
    expect((await putPermissions(loopback("/api/permissions", { method: "PUT", body: JSON.stringify({ rules: { Bash: "yes" } }) }))).status).toBe(400);
    expect((await putPermissions(loopback("/api/permissions", { method: "PUT", body: JSON.stringify({ rules: "allow" }) }))).status).toBe(400);
    expect(save).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------ runtime.js

class FakeEl {
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  children: FakeEl[] = [];
  parentNode: FakeEl | null = null;
  isConnected = true;
  offsetParent: unknown = {};
  clientWidth = 800;
  clientHeight = 600;
  constructor(public tag = "div") {}
  setAttribute(n: string, v: string) { this.attrs[n] = String(v); }
  getAttribute(n: string) { return n in this.attrs ? this.attrs[n] : null; }
  hasAttribute(n: string) { return n in this.attrs; }
  removeAttribute(n: string) { delete this.attrs[n]; }
  appendChild(c: FakeEl) { c.parentNode = this; this.children.push(c); return c; }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((x) => x !== this); }
  getBoundingClientRect() { return { left: 0, top: 0, width: 300, height: 200 }; }
}

function loadRuntime() {
  const posted: any[] = [];
  const listeners: Record<string, Function[]> = {};
  const parent = { postMessage: (m: any) => posted.push(m) };
  const box = new FakeEl();
  box.setAttribute("data-canvas-box", "a");
  const html = new FakeEl("html");
  const doc: any = {
    documentElement: html,
    body: new FakeEl("body"),
    head: new FakeEl("head"),
    readyState: "complete",
    createElement: (t: string) => new FakeEl(t),
    getElementById: () => null,
    querySelectorAll: (sel: string) => (sel === "[data-canvas-box]" ? [box] : []),
    addEventListener: () => {},
  };
  const sandbox: any = {
    __sessionId: "s",
    __serverOrigin: "",
    parent,
    document: doc,
    addEventListener: (t: string, f: Function) => (listeners[t] ||= []).push(f),
    removeEventListener: () => {},
    getComputedStyle: () => ({ position: "relative" }),
    location: { origin: "http://x", pathname: "/session/s", search: "" },
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout,
    clearTimeout,
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: (f: Function) => setTimeout(f, 0),
    WeakSet,
  };
  sandbox.window = sandbox;
  const src = fs.readFileSync(path.join(process.cwd(), "public", "canvas", "runtime.js"), "utf8");
  vm.runInContext(src, vm.createContext(sandbox));
  const message = (data: unknown, source: unknown) => (listeners.message ?? []).forEach((f) => f({ data, source }));
  return { win: sandbox, parent, posted, box, message };
}

describe("runtime.js (main canvas)", () => {
  afterEach(() => vi.useRealTimers());

  it("takes box.state only from the parent page, never from a box iframe or itself", () => {
    vi.useFakeTimers();
    const rt = loadRuntime();
    const states = { type: "box.state", boxes: [{ box: "a", revision: 1 }] };
    rt.message(states, { not: "the parent" }); // e.g. a box iframe
    rt.message(states, rt.win); // the page's own code
    rt.message(states, null); // a synthetic MessageEvent
    vi.advanceTimersByTime(50);
    expect(rt.box.children.some((c) => c.hasAttribute("data-box-frame"))).toBe(false);

    rt.message(states, rt.parent);
    vi.advanceTimersByTime(50);
    const frame = rt.box.children.find((c) => c.hasAttribute("data-box-frame"));
    expect(frame?.getAttribute("data-rev")).toBe("1");
  });

  it("a burst of resizes posts ONE viewport report, with the final size", () => {
    vi.useFakeTimers();
    const rt = loadRuntime();
    vi.advanceTimersByTime(1000); // the load-time reports
    rt.posted.length = 0;
    const de = rt.win.document.documentElement as FakeEl;
    for (const w of [700, 650, 600]) {
      de.clientWidth = w;
      rt.win.__reportCanvasViewport();
      vi.advanceTimersByTime(20);
    }
    expect(rt.posted.filter((m) => m.type === "canvas.viewport")).toEqual([]);
    vi.advanceTimersByTime(200);
    expect(rt.posted.filter((m) => m.type === "canvas.viewport")).toEqual([
      { type: "canvas.viewport", sessionId: "s", width: 600, height: 600 },
    ]);
  });
});
