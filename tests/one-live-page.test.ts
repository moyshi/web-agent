/**
 * Tests: one live page per session.
 *
 *  - LivePages: who may connect without asking (live page, no other page,
 *    closed tab, stream gone past the grace), take-over, isLive
 *  - session topic on the shared stream: a second page gets page.elsewhere
 *    and no feed; Move here (takeOver) takes the session and the old page's feed ends
 *    with page.taken_over; a reload of the live page just reconnects
 *  - MUST: an open approval card shows on the page it moves to / the
 *    reloaded page (bootstrap snapshot, not replay) and is answered there;
 *    the old page's decision is refused
 *  - a waiting submit's pending text is in the new page's bootstrap and
 *    ends with the turn
 *  - submits / run_js replies / state posts from a page that is not live → 409
 */

import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LivePages } from "@/agent/live-page";
import { defaultEngine } from "@/agent/engine";
import { defaultSessionManager } from "@/agent/session-store";
import { defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import { StreamHub } from "@/transport/stream-hub";
import { subscribeTopic } from "@/transport/stream-topics";
import { openSessionTopic, type SessionTopic } from "./helpers/session-topic";
import { POST as postDecision } from "@/app/api/permissions/decision/route";
import { POST as postSubmit } from "@/app/api/canvas/submit/route";
import { POST as postRunJs } from "@/app/api/canvas/run-js/route";
import { POST as postState } from "@/app/api/canvas/state/route";
import type { PermissionResult } from "@/agent/permission-broker";

// ------------------------------------------------------------ LivePages

describe("LivePages", () => {
  function pages() {
    let now = 1000;
    const live = new LivePages(8000, () => now);
    return { live, advance: (ms: number) => (now += ms) };
  }

  it("the first page connects; another page must ask while it is live", () => {
    const { live } = pages();
    expect(live.canConnect("s", "A")).toBe(true);
    live.connect("s", "A", () => {});
    expect(live.canConnect("s", "A")).toBe(true); // same page (reload / reconnect)
    expect(live.canConnect("s", "B")).toBe(false);
    expect(live.isLive("s", "A")).toBe(true);
    expect(live.isLive("s", "B")).toBe(false);
    expect(live.canConnect("other", "B")).toBe(true); // per session
  });

  it("Move here: the old page's stream is taken over; the new page is live", () => {
    const { live } = pages();
    const takenOver = vi.fn();
    const closeA = live.connect("s", "A", takenOver);
    live.connect("s", "B", () => {});
    expect(takenOver).toHaveBeenCalledTimes(1);
    expect(live.isLive("s", "B")).toBe(true);
    expect(live.isLive("s", "A")).toBe(false);
    closeA(false); // the taken-over stream closing changes nothing
    expect(live.isLive("s", "B")).toBe(true);
    expect(live.canConnect("s", "A")).toBe(false);
  });

  it("a closed tab frees the session at once; a server-side close only after the grace", () => {
    const { live, advance } = pages();
    live.connect("s", "A", () => {})(true); // tab closed (request aborted)
    expect(live.canConnect("s", "B")).toBe(true);

    live.connect("s", "C", () => {})(false); // stream lifetime: C reconnects soon
    expect(live.canConnect("s", "D")).toBe(false);
    expect(live.isLive("s", "C")).toBe(true); // its posts in the gap still count
    advance(8001); // no reconnect (slept laptop): never blocks for long
    expect(live.canConnect("s", "D")).toBe(true);
  });
});

// ------------------------------------------------------------ routes

const loopback = (url: string, init: RequestInit = {}) =>
  new Request(`http://127.0.0.1:3000${url}`, {
    ...init,
    headers: { host: "127.0.0.1:3000", "content-type": "application/json", ...(init.headers ?? {}) },
  });

const post = (url: string, body: unknown) => loopback(url, { method: "POST", body: JSON.stringify(body) });

const hub = new StreamHub();
const workspaces: string[] = [];
const streams: SessionTopic[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const s of streams.splice(0)) s.close();
  for (const ws of workspaces.splice(0)) defaultCanvasWatcherManager.stop(ws);
});

function newSession() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "wa-onepage-"));
  workspaces.push(ws);
  return defaultSessionManager.createSession({ workspacePath: ws }).sessionId;
}

/** One page subscribes the session on its stream (POST /api/stream/subscribe). */
async function connect(sid: string, pageId: string, opts: { takeOver?: boolean } = {}) {
  const stream = await openSessionTopic(hub, sid, pageId, opts);
  expect(stream.result).toEqual({ ok: true });
  streams.push(stream);
  return stream;
}
/** An approval card the main agent waits on (canUseTool → ask). */
function askApproval(sid: string): Promise<PermissionResult> {
  const canUseTool = defaultEngine.broker.createCanUseTool(sid, { mode: "default", rules: {}, allow: [], deny: [], ask: [] });
  return canUseTool("Bash", { command: "ls" });
}

describe("session topic: one live page", () => {
  it("a second page gets page.elsewhere (the last canvas) and no stream; Move here takes over", async () => {
    const sid = newSession();
    const a = await connect(sid, "page-A");
    await a.waitFor("session.bootstrap");

    const b = await connect(sid, "page-B");
    const elsewhere = await b.waitFor("page.elsewhere");
    expect(elsewhere.data.payload.tree).toBeDefined();
    await b.waitEnded();
    expect(b.frames.map((f) => f.event)).toEqual(["page.elsewhere"]);
    expect(defaultEngine.isLivePage(sid, "page-A")).toBe(true);

    // Move here.
    const b2 = await connect(sid, "page-B", { takeOver: true });
    await b2.waitFor("session.bootstrap");
    await a.waitFor("page.taken_over");
    await a.waitEnded();
    expect(defaultEngine.isLivePage(sid, "page-B")).toBe(true);
    expect(defaultEngine.isLivePage(sid, "page-A")).toBe(false);

    // ...and back: A asks, then takes it back; B is told.
    const a2 = await connect(sid, "page-A");
    await a2.waitFor("page.elsewhere");
    const a3 = await connect(sid, "page-A", { takeOver: true });
    await a3.waitFor("session.bootstrap");
    await b2.waitFor("page.taken_over");
  });

  it("a reload of the live page reconnects with no box; a closed tab frees the session", async () => {
    const sid = newSession();
    const a = await connect(sid, "page-A");
    await a.waitFor("session.bootstrap");

    // F5: the old page's stream goes away, the same page id connects again.
    a.close();
    const reloaded = await connect(sid, "page-A");
    await reloaded.waitFor("session.bootstrap");

    // The tab is closed: a new page connects without a box.
    reloaded.close();
    const b = await connect(sid, "page-B");
    await b.waitFor("session.bootstrap");
  });
});

describe("pending state follows the page (MUST)", () => {
  it("an open approval card shows on the page it moved to and is answered there; the old page is refused", async () => {
    const sid = newSession();
    const a = await connect(sid, "page-A");
    await a.waitFor("session.bootstrap");

    const answer = askApproval(sid);
    const request = await a.waitFor("permission.request");
    const requestId = request.data.payload.requestId as string;

    // Move to page B: the card comes with B's bootstrap (snapshot, not replay).
    const b = await connect(sid, "page-B", { takeOver: true });
    const boot = await b.waitFor("session.bootstrap");
    expect(boot.data.payload.approvals.map((p: { requestId: string }) => p.requestId)).toEqual([requestId]);

    // The old page may no longer answer it.
    const fromA = await postDecision(post("/api/permissions/decision", { sessionId: sid, pageId: "page-A", requestId, decision: "deny" }));
    expect(fromA.status).toBe(409);

    // The new page answers it.
    const fromB = await postDecision(post("/api/permissions/decision", { sessionId: sid, pageId: "page-B", requestId, decision: "allow_once" }));
    expect(await fromB.json()).toMatchObject({ resolved: true });
    expect(await answer).toEqual({ behavior: "allow" });
    await b.waitFor("permission.resolved");
  });

  it("a reload mid-approval: the card is in the reloaded page's bootstrap and still answerable", async () => {
    const sid = newSession();
    const a = await connect(sid, "page-A");
    await a.waitFor("session.bootstrap");
    const answer = askApproval(sid);
    const requestId = (await a.waitFor("permission.request")).data.payload.requestId as string;

    a.close();
    const reloaded = await connect(sid, "page-A"); // fresh load: no Last-Event-ID
    const boot = await reloaded.waitFor("session.bootstrap");
    expect(boot.data.payload.approvals.map((p: { requestId: string }) => p.requestId)).toEqual([requestId]);

    const res = await postDecision(post("/api/permissions/decision", { sessionId: sid, pageId: "page-A", requestId, decision: "deny", reason: "no" }));
    expect(await res.json()).toMatchObject({ resolved: true });
    expect(await answer).toMatchObject({ behavior: "deny" });
  });

  it("a card of another session cannot be answered through this one", async () => {
    const sid = newSession();
    const other = newSession();
    const answer = askApproval(other);
    const requestId = defaultEngine.broker.listPending(other)[0].requestId;
    const res = await postDecision(post("/api/permissions/decision", { sessionId: sid, pageId: "p", requestId, decision: "allow_once" }));
    expect(await res.json()).toMatchObject({ resolved: false });
    defaultEngine.broker.rejectAllForSession(other);
    await answer;
  });

  it("a waiting submit's pending text is in the new page's bootstrap; the turn end clears it", async () => {
    const sid = newSession();
    vi.spyOn(defaultEngine.runner, "send").mockReturnValue({ steered: true });
    const a = await connect(sid, "page-A");
    await a.waitFor("session.bootstrap");

    const sent = await postSubmit(post("/api/canvas/submit", { sessionId: sid, pageId: "page-A", action: "go", pendingText: "Building…" }));
    expect(sent.status).toBe(200);
    defaultEngine.setStatus(sid, "running");

    const b = await connect(sid, "page-B", { takeOver: true });
    expect((await b.waitFor("session.bootstrap")).data.payload.pendingSubmit).toBe("Building…");

    defaultEngine.setStatus(sid, "ready");
    expect(defaultEngine.createBootstrapEnvelope(sid).payload.pendingSubmit).toBeUndefined();
  });
});

describe("only the live page is heard", () => {
  it("submit, run_js reply and state post from another page → 409", async () => {
    const sid = newSession();
    const a = await connect(sid, "page-A");
    await a.waitFor("session.bootstrap");

    const submit = await postSubmit(post("/api/canvas/submit", { sessionId: sid, pageId: "page-B", action: "go" }));
    expect(submit.status).toBe(409);
    const runJs = await postRunJs(post("/api/canvas/run-js", { sessionId: sid, pageId: "page-B", requestId: "r", result: {} }));
    expect(runJs.status).toBe(409);
    const state = await postState(post("/api/canvas/state", { sessionId: sid, pageId: "page-B", patch: { a: 1 } }));
    expect(state.status).toBe(409);

    const ok = await postState(post("/api/canvas/state", { sessionId: sid, pageId: "page-A", patch: { a: 1 } }));
    expect(await ok.json()).toEqual({ state: { a: 1 } });
  });

  it("a subscription without a page id is refused", async () => {
    const sid = newSession();
    const closeStream = hub.attach("no-page-client", { sendRaw: () => true });
    const res = await subscribeTopic(hub, { client: "no-page-client", topic: `session:${sid}`, pageId: "", on: true });
    expect(res).toMatchObject({ ok: false, status: 400 });
    closeStream(true);
  });
});
