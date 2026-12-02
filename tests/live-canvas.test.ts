/**
 * Tests: live canvas plumbing (part ④) + sidecar persistence (part ③)
 *
 *  - watcher: real chokidar in a temp dir, ~150ms debounce coalesces a
 *    burst of writes into ONE snapshot; sibling saves re-emit
 *  - file route: traversal guard (../, encoded, backslash, drive) → 404,
 *    happy path streams with the right content type, unknown session → 404
 *  - sidecar: save → fresh store lazy-loads → status settles
 *  - iframe base href points at the file route
 *  - wire union is 8 (canvas.patch gone, canvas.run_js transient)
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, afterEach } from "vitest";
import {
  SessionCanvasWatcher,
  WATCH_DEBOUNCE_MS,
  buildCanvasEntryTree,
} from "@/agent/canvas-watcher";
import { resolveCanvasFile, contentTypeFor } from "@/agent/canvas-files";
import {
  SessionStore,
  defaultSessionManager,
  sessionSidecarPath,
  parseSessionSidecar,
} from "@/agent/session-store";
import { isSdkSessionUuid } from "@/agent/sdk-runner";
import { EnvelopeFactory } from "@/agent/envelope-factory";
import { buildIframeDocument } from "@/renderer/iframe-document";
import { SERVER_EVENT_TYPES } from "@/app/session/[id]/hooks/use-session-events";
import { GET as getCanvasFile } from "@/app/api/canvas/files/[...path]/route";
import type { ComponentTree, ServerEvent } from "@/protocol";

function tempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wa-live-"));
}

function canvasMain(ws: string, canvasId = "s1"): string {
  const dir = path.join(ws, ".claude", "web-agent", "canvas", canvasId, "main");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("canvas watcher (real chokidar)", () => {
  const watchers: SessionCanvasWatcher[] = [];
  afterEach(() => {
    for (const w of watchers.splice(0)) w.stop();
  });

  function startWatcher(ws: string) {
    const trees: ComponentTree[] = [];
    const invalid: string[] = [];
    let rev = 0;
    const watcher = new SessionCanvasWatcher(ws, {
      nextRevision: () => ++rev,
      onTree: (_sess, _dir, tree) => trees.push(tree),
      onInvalid: (_sess, _dir, error) => invalid.push(error),
    });
    watcher.start();
    watchers.push(watcher);
    return { watcher, trees, invalid };
  }

  it("debounces a burst of writes into one validated tree.snapshot", async () => {
    const ws = tempWorkspace();
    const dir = canvasMain(ws);
    const { watcher, trees } = startWatcher(ws);
    await watcher.whenReady();

    const file = path.join(dir, "main.html");
    fs.writeFileSync(file, "<div id='slide-root'>v1</div>");
    fs.writeFileSync(file, "<div id='slide-root'>v2</div>");
    fs.writeFileSync(file, "<div id='slide-root'>v3</div>");

    const deadline = Date.now() + 3000;
    while (trees.length === 0 && Date.now() < deadline) await sleep(25);
    await sleep(WATCH_DEBOUNCE_MS * 3); // any straggler events must coalesce

    expect(trees).toHaveLength(1);
    expect(trees[0].root.kind).toBe("html");
    expect((trees[0].root as { html: string }).html).toContain("v3");
  });

  it("a sibling asset save re-emits even when main.html is unchanged", async () => {
    const ws = tempWorkspace();
    const dir = canvasMain(ws);
    fs.writeFileSync(path.join(dir, "main.html"), `<link rel="stylesheet" href="styles.css"><div>x</div>`);
    const { watcher, trees } = startWatcher(ws);

    watcher.processAgentDir("s1", "main");
    expect(trees).toHaveLength(1);
    watcher.processAgentDir("s1", "main"); // pure noise → skipped
    expect(trees).toHaveLength(1);

    fs.writeFileSync(path.join(dir, "styles.css"), "body{color:red}");
    watcher.processAgentDir("s1", "main");
    expect(trees).toHaveLength(2);
  });

  it("missing entry reports invalid; buildCanvasEntryTree picks html over tsx", () => {
    const ws = tempWorkspace();
    const dir = canvasMain(ws);
    const missing = buildCanvasEntryTree(ws, "s1", "main", 1);
    expect(missing.ok).toBe(false);

    fs.writeFileSync(path.join(dir, "main.tsx"), "export default function App(){return null}");
    const tsx = buildCanvasEntryTree(ws, "s1", "main", 2);
    expect(tsx.ok && tsx.tree.root.kind).toBe("tsx");

    fs.writeFileSync(path.join(dir, "main.html"), "<div>h</div>");
    const html = buildCanvasEntryTree(ws, "s1", "main", 3);
    expect(html.ok && html.tree.root.kind).toBe("html");
  });
});

describe("canvas file route + traversal guard", () => {
  it("resolveCanvasFile rejects every escape attempt", () => {
    const ws = tempWorkspace();
    const bad: Array<[string, string[]]> = [
      ["main", ["..", "..", "secret.txt"]],
      ["main", ["%2e%2e", "secret.txt"]],
      ["main", ["..%2fsecret.txt"]],
      ["main", ["..%5csecret.txt"]],
      ["main", ["sub\\..\\..\\x"]],
      ["main", ["C:"]],
      ["main", ["%E0%A4%A"]], // malformed percent-encoding
      ["..", ["main.html"]],
      ["main", []],
      ["main", [""]],
    ];
    for (const [agent, segs] of bad) {
      const r = resolveCanvasFile(ws, "s1", agent, segs);
      expect(r.ok, `${agent}/${segs.join("/")}`).toBe(false);
      if (!r.ok) expect(r.status).toBe(404);
    }

    const ok = resolveCanvasFile(ws, "s1", "main", ["assets", "data.json"]);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.absPath).toBe(path.join(ws, ".claude", "web-agent", "canvas", "s1", "main", "assets", "data.json"));
      expect(ok.contentType).toContain("application/json");
    }
    expect(contentTypeFor("styles.css")).toContain("text/css");
    expect(contentTypeFor("app.js")).toContain("javascript");
    expect(contentTypeFor("blob.bin")).toBe("application/octet-stream");
  });

  it("GET /api/canvas/files streams a sibling, 404s traversal + unknown sessions, 403s non-loopback", async () => {
    const ws = tempWorkspace();
    const session = defaultSessionManager.registerSession(`sess-route-${Date.now()}`, { workspacePath: ws });
    const dir = canvasMain(ws, session.sessionId);
    fs.writeFileSync(path.join(dir, "styles.css"), "body{color:red}");
    fs.writeFileSync(path.join(ws, "secret.txt"), "TOP SECRET");
    // Another session's canvas on the same workspace is NOT reachable through this session.
    fs.writeFileSync(path.join(canvasMain(ws, "sess-other"), "only-other.css"), "x");

    const call = (segs: string[], host = "127.0.0.1:3000") =>
      getCanvasFile(
        new Request(`http://${host}/api/canvas/files/${segs.join("/")}`, { headers: { host } }),
        { params: Promise.resolve({ path: segs }) }
      );

    const ok = await call([session.sessionId, "main", "styles.css"]);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("text/css");
    expect(await ok.text()).toBe("body{color:red}");

    for (const segs of [
      [session.sessionId, "main", "..", "..", "..", "..", "secret.txt"],
      [session.sessionId, "main", "%2e%2e", "%2e%2e", "%2e%2e", "%2e%2e", "secret.txt"],
      [session.sessionId, "..", "secret.txt"],
    ]) {
      const res = await call(segs);
      expect(res.status, segs.join("/")).toBe(404);
      expect(await res.text()).not.toContain("TOP SECRET");
    }

    expect((await call(["sess-does-not-exist", "main", "styles.css"])).status).toBe(404);
    expect((await call([session.sessionId, "main", "missing.css"])).status).toBe(404);
    expect((await call([session.sessionId, "main", "only-other.css"])).status).toBe(404);
    expect((await call([session.sessionId, "main", "styles.css"], "evil.example")).status).toBe(403);
  });

  it("buildIframeDocument points <base href> at the file route (html + tsx)", () => {
    const html = buildIframeDocument({ html: "<p>x</p>", sessionId: "sess-1", serverOrigin: "http://127.0.0.1:3000" });
    expect(html).toContain('<base href="http://127.0.0.1:3000/api/canvas/files/sess-1/main/" />');
    const tsx = buildIframeDocument({ js: "function App(){}", sessionId: "s 2", serverOrigin: "", mode: "tsx", agentDir: "agent-7" });
    expect(tsx).toContain('<base href="/api/canvas/files/s%202/agent-7/" />');
  });
});

describe("session sidecar persistence", () => {
  it("round-trips workspace/model/effort/mode/timestamps and settles status on load", () => {
    const ws = tempWorkspace();
    const dir = path.join(tempWorkspace(), "sessions");
    const a = new SessionStore(dir);
    const created = a.createSession({ workspacePath: ws, model: "sonnet", permissionMode: "acceptEdits", effort: "low" });
    a.setSessionModel(created.sessionId, { model: "opus", effort: "high" });
    a.updateSessionStatus(created.sessionId, "running"); // transient — not persisted

    const file = sessionSidecarPath(created.sessionId, dir);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]); // atomic: no temp file left

    // fresh process: lazy load on first get/ensure
    const b = new SessionStore(dir);
    expect(b.getSession(created.sessionId)).toBeUndefined(); // nothing eager
    const loaded = b.registerSession(created.sessionId);
    expect(loaded.workspacePath).toBe(ws);
    expect(loaded.model).toBe("opus");
    expect(loaded.permissionMode).toBe("acceptEdits");
    expect(loaded.effort).toBe("high");
    expect(loaded.createdAt).toBe(created.createdAt);
    expect(loaded.status).toBe("ready");
    expect(loaded.started).toBe(false); // minted here, never ran

    // interrupted survives; anything in-flight settles to ready
    a.updateSessionStatus(created.sessionId, "interrupted"); // persisted
    const c = new SessionStore(dir);
    expect(c.findSession(created.sessionId)?.status).toBe("interrupted");
    expect(parseSessionSidecar(JSON.stringify({ sessionId: "x", workspacePath: ws, status: "waiting_for_input" }))?.status).toBe("ready");
    expect(parseSessionSidecar("{ corrupt")).toBeNull();

    // delete drops the sidecar
    c.dropSidecar(created.sessionId);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("session ids are UUIDs minted once; `started` persists; legacy sidecars load as unknown", () => {
    const ws = tempWorkspace();
    const dir = path.join(tempWorkspace(), "sessions");
    const a = new SessionStore(dir);
    const created = a.createSession({ workspacePath: ws });
    expect(isSdkSessionUuid(created.sessionId)).toBe(true);
    expect(created.started).toBe(false);
    expect(a.createSession({ workspacePath: ws }).sessionId).not.toBe(created.sessionId);

    a.markStarted(created.sessionId);
    const b = new SessionStore(dir);
    const reloaded = b.findSession(created.sessionId);
    expect(reloaded?.sessionId).toBe(created.sessionId); // same id, same sidecar
    expect(reloaded?.started).toBe(true);

    // sidecars written before `started` existed → unknown (runner tries resume first)
    const legacy = parseSessionSidecar(JSON.stringify({ sessionId: "legacy", workspacePath: ws }))!;
    expect(legacy.started).toBeUndefined();
  });
});

describe("wire protocol primitives", () => {
  it("the ServerEvent union is 12 (+ transient canvas.run_js, page.*; canvas.host_state, session.background_tasks) — canvas.patch, canvas.state and session.id are gone", () => {
    expect(SERVER_EVENT_TYPES).toHaveLength(12);
    expect(SERVER_EVENT_TYPES as readonly string[]).toContain("canvas.host_state");
    expect(SERVER_EVENT_TYPES as readonly string[]).toContain("session.background_tasks");
    expect(SERVER_EVENT_TYPES as readonly string[]).not.toContain("canvas.state");
    expect(SERVER_EVENT_TYPES as readonly string[]).toContain("page.elsewhere");
    expect(SERVER_EVENT_TYPES as readonly string[]).toContain("page.taken_over");
    expect(SERVER_EVENT_TYPES as readonly string[]).toContain("box.state");
    expect(SERVER_EVENT_TYPES as readonly string[]).toContain("canvas.run_js");
    expect(SERVER_EVENT_TYPES as readonly string[]).not.toContain("canvas.patch");
    expect(SERVER_EVENT_TYPES as readonly string[]).not.toContain("session.id");
    // @ts-expect-error canvas.patch is no longer a ServerEvent type
    const dead: ServerEvent["type"] = "canvas.patch";
    void dead;
    // @ts-expect-error session.id is gone — ids never change, nothing to adopt
    const deadId: ServerEvent["type"] = "session.id";
    void deadId;
  });

  it("envelope factory ids are monotonic per session", () => {
    const f = new EnvelopeFactory();
    expect(f.build("s", "native-s", "session.status", { nativeStatus: "ready" }).eventId).toBe("s-1");
    expect(f.build("s", "native-s", "session.status", { nativeStatus: "ready" }).eventId).toBe("s-2");
    expect(f.build("t", "native-t", "session.status", { nativeStatus: "ready" }).eventId).toBe("t-1");
  });
});
