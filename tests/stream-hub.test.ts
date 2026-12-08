/**
 * Tests: the browser's shared stream, server side.
 *
 *  - StreamHub: frames carry topic + page id; unsubscribe / re-subscribe /
 *    server end / client disconnect stop the right feeds with the right
 *    `gone`; a reconnect under the same client id replaces the old stream
 *  - routes: GET /api/stream + POST /api/stream/subscribe — a session topic
 *    gets its bootstrap; one live page per session works per page id on ONE
 *    stream (page.elsewhere, Move here → page.taken_over, end frames);
 *    unsubscribe and a closed stream free the session; sidebar snapshot;
 *    bad requests are 400 / 404
 */

import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StreamHub, type StreamFrame } from "@/transport/stream-hub";
import { defaultStreamHub } from "@/transport/stream-hub";
import { defaultEngine } from "@/agent/engine";
import { defaultSessionManager } from "@/agent/session-store";
import { defaultCanvasWatcherManager } from "@/agent/canvas-watcher";
import { GET as getStream } from "@/app/api/stream/route";
import { POST as postSubscribe } from "@/app/api/stream/subscribe/route";

// ------------------------------------------------------------ StreamHub

function pipe() {
  const frames: StreamFrame[] = [];
  return {
    frames,
    sendRaw: (text: string) => {
      frames.push(JSON.parse(text.replace(/^data: /, "")));
      return true;
    },
  };
}

describe("StreamHub", () => {
  it("frames name their topic and page id; unknown clients are refused", () => {
    const hub = new StreamHub();
    const p = pipe();
    hub.attach("c1", p);
    expect(hub.subscribe("nope", "sidebar", "A", () => () => {})).toBe(false);
    hub.subscribe("c1", "session:s", "A", (sink) => {
      sink.send("session.bootstrap", { x: 1 });
      return () => {};
    });
    expect(p.frames).toEqual([{ topic: "session:s", pageId: "A", type: "session.bootstrap", data: { x: 1 } }]);
  });

  it("unsubscribe stops only that subscription, as a page that went away", () => {
    const hub = new StreamHub();
    hub.attach("c1", pipe());
    const stopA = vi.fn();
    const stopB = vi.fn();
    hub.subscribe("c1", "session:s", "A", () => stopA);
    hub.subscribe("c1", "session:s", "B", () => stopB);
    expect(hub.unsubscribe("c1", "session:s", "A")).toBe(true);
    expect(stopA).toHaveBeenCalledWith(true);
    expect(stopB).not.toHaveBeenCalled();
    expect(hub.unsubscribe("c1", "session:s", "A")).toBe(false);
    expect(hub.stats()).toEqual({ clients: 1, subscriptions: 1 });
  });

  it("the same subscription again replaces the old one, which stops BEFORE the new one starts", () => {
    const hub = new StreamHub();
    hub.attach("c1", pipe());
    const order: string[] = [];
    hub.subscribe("c1", "sidebar", "A", () => (gone) => order.push(`stop1:${gone}`));
    hub.subscribe("c1", "sidebar", "A", () => {
      order.push("start2");
      return () => {};
    });
    expect(order).toEqual(["stop1:true", "start2"]);
    expect(hub.stats().subscriptions).toBe(1);
  });

  it("the server ends a subscription: one end frame, stop(false), later sends dropped", () => {
    const hub = new StreamHub();
    const p = pipe();
    hub.attach("c1", p);
    const stop = vi.fn();
    let sink!: Parameters<Parameters<StreamHub["subscribe"]>[3]>[0];
    hub.subscribe("c1", "session:s", "A", (s) => {
      sink = s;
      return stop;
    });
    sink.send("page.taken_over", {});
    sink.end("stop");
    expect(sink.isClosed()).toBe(true);
    expect(sink.send("activity.append", {})).toBe(false);
    expect(stop).toHaveBeenCalledWith(false);
    expect(p.frames.map((f) => f.type ?? `end:${f.end}`)).toEqual(["page.taken_over", "end:stop"]);
    expect(hub.stats().subscriptions).toBe(0);
  });

  it("ended while starting: the feed is stopped at once", () => {
    const hub = new StreamHub();
    hub.attach("c1", pipe());
    const stop = vi.fn();
    hub.subscribe("c1", "sidebar", "A", (sink) => {
      sink.end("retry");
      return stop;
    });
    expect(stop).toHaveBeenCalledWith(false);
  });

  it("the client's stream closes: every subscription stops with its `gone`; the client is forgotten", () => {
    const hub = new StreamHub();
    const detach = hub.attach("c1", pipe());
    const stops = [vi.fn(), vi.fn()];
    hub.subscribe("c1", "session:s", "A", () => stops[0]);
    hub.subscribe("c1", "sidebar", "A", () => stops[1]);
    detach(true);
    expect(stops[0]).toHaveBeenCalledWith(true);
    expect(stops[1]).toHaveBeenCalledWith(true);
    expect(hub.stats()).toEqual({ clients: 0, subscriptions: 0 });
  });

  it("a reconnect under the same client id replaces the old stream; the old one's close changes nothing", () => {
    const hub = new StreamHub();
    const detachOld = hub.attach("c1", pipe());
    const stopOld = vi.fn();
    hub.subscribe("c1", "sidebar", "A", () => stopOld);
    const fresh = pipe();
    hub.attach("c1", fresh);
    expect(stopOld).toHaveBeenCalledWith(true);
    hub.subscribe("c1", "sidebar", "A", (sink) => {
      sink.send("list", 1);
      return () => {};
    });
    detachOld(false);
    expect(hub.has("c1")).toBe(true);
    expect(hub.stats().subscriptions).toBe(1);
    expect(fresh.frames).toHaveLength(1);
  });
});

// ------------------------------------------------------------ routes

const loopback = (url: string, init: RequestInit = {}) =>
  new Request(`http://127.0.0.1:3000${url}`, {
    ...init,
    headers: { host: "127.0.0.1:3000", "content-type": "application/json", ...(init.headers ?? {}) },
  });

const subscribe = (body: Record<string, unknown>) =>
  postSubscribe(loopback("/api/stream/subscribe", { method: "POST", body: JSON.stringify(body) }));

/** One client's stream: frames as they arrive. */
async function openClient(client: string, signal?: AbortSignal) {
  const res = await getStream(loopback(`/api/stream?client=${client}`, { signal }) as any);
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const frames: StreamFrame[] = [];
  let buf = "";
  let ended = false;
  const pump = (async () => {
    for (;;) {
      const next = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (next.done) break;
      buf += decoder.decode(next.value);
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = /^data: (.*)$/m.exec(chunk)?.[1];
        if (data) frames.push(JSON.parse(data));
      }
    }
    ended = true;
  })();
  const stream = {
    frames,
    ended: () => ended,
    for: (topic: string, pageId: string) => frames.filter((f) => f.topic === topic && f.pageId === pageId),
    async waitFor(topic: string, pageId: string, what: string): Promise<StreamFrame> {
      const match = (f: StreamFrame) => f.topic === topic && f.pageId === pageId && (f.type === what || `end:${f.end}` === what);
      await vi.waitFor(() => expect(frames.some(match)).toBe(true), { timeout: 2000 });
      return frames.find(match)!;
    },
    async close() {
      await reader.cancel().catch(() => {});
      await pump;
    },
  };
  clients.push(stream);
  return stream;
}

const workspaces: string[] = [];
const clients: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of clients.splice(0)) await c.close();
  for (const ws of workspaces.splice(0)) defaultCanvasWatcherManager.stop(ws);
});

function newSession() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "wa-stream-"));
  workspaces.push(ws);
  return defaultSessionManager.createSession({ workspacePath: ws }).sessionId;
}

describe("/api/stream: one stream, many topics", () => {
  it("a session topic gets its bootstrap and live events, for its page only", async () => {
    const sid = newSession();
    const other = newSession();
    const c = await openClient("route-c1");
    expect((await subscribe({ client: "route-c1", topic: `session:${sid}`, pageId: "A", on: true })).status).toBe(200);
    expect((await subscribe({ client: "route-c1", topic: `session:${other}`, pageId: "B", on: true })).status).toBe(200);
    await c.waitFor(`session:${sid}`, "A", "session.bootstrap");
    await c.waitFor(`session:${other}`, "B", "session.bootstrap");

    defaultEngine.setStatus(sid, "running");
    await c.waitFor(`session:${sid}`, "A", "session.status");
    expect(c.for(`session:${other}`, "B").some((f) => f.type === "session.status")).toBe(false);
    defaultEngine.setStatus(sid, "ready");
  });

  it("one live page per session on ONE stream: elsewhere, Move here, taken over", async () => {
    const sid = newSession();
    const topic = `session:${sid}`;
    const c = await openClient("route-c2");
    await subscribe({ client: "route-c2", topic, pageId: "A", on: true });
    await c.waitFor(topic, "A", "session.bootstrap");

    // A second tab of the same browser: page.elsewhere, then the server ends it.
    await subscribe({ client: "route-c2", topic, pageId: "B", on: true });
    const elsewhere = await c.waitFor(topic, "B", "page.elsewhere");
    expect((elsewhere.data as any).payload.tree).toBeDefined();
    await c.waitFor(topic, "B", "end:stop");
    expect(defaultEngine.isLivePage(sid, "A")).toBe(true);

    // Move here.
    await subscribe({ client: "route-c2", topic, pageId: "B", on: true, takeOver: true });
    await c.waitFor(topic, "B", "session.bootstrap");
    await c.waitFor(topic, "A", "page.taken_over");
    await c.waitFor(topic, "A", "end:stop");
    expect(defaultEngine.isLivePage(sid, "B")).toBe(true);
    expect(defaultEngine.isLivePage(sid, "A")).toBe(false);
  });

  it("unsubscribe frees the session at once (tab closed / navigated away)", async () => {
    const sid = newSession();
    const topic = `session:${sid}`;
    const c = await openClient("route-c3");
    await subscribe({ client: "route-c3", topic, pageId: "A", on: true });
    await c.waitFor(topic, "A", "session.bootstrap");
    expect(defaultEngine.pages.canConnect(sid, "Z")).toBe(false);
    expect((await subscribe({ client: "route-c3", topic, pageId: "A", on: false })).status).toBe(200);
    expect(defaultEngine.pages.canConnect(sid, "Z")).toBe(true);
  });

  it("the stream goes away: its subscriptions stop and free their sessions; the client is forgotten", async () => {
    const sid = newSession();
    const topic = `session:${sid}`;
    const tab = new AbortController();
    const c = await openClient("route-c4", tab.signal);
    const engineSubscribe = vi.spyOn(defaultEngine, "subscribe");
    await subscribe({ client: "route-c4", topic, pageId: "A", on: true });
    await c.waitFor(topic, "A", "session.bootstrap");
    expect(engineSubscribe).toHaveBeenCalledTimes(1);
    const before = defaultStreamHub.stats().subscriptions;

    tab.abort();
    await vi.waitFor(() => expect(defaultStreamHub.has("route-c4")).toBe(false));
    expect(defaultStreamHub.stats().subscriptions).toBe(before - 1);
    expect(defaultEngine.pages.canConnect(sid, "Z")).toBe(true);
    // A late subscribe for the gone client is refused.
    expect((await subscribe({ client: "route-c4", topic, pageId: "A", on: true })).status).toBe(404);
  });

  it("sidebar topic: the snapshot first", async () => {
    vi.spyOn(defaultEngine, "startSessionIndex").mockImplementation(() => {});
    vi.spyOn(defaultEngine.sessionIndex, "ready").mockResolvedValue(undefined as never);
    vi.spyOn(defaultEngine.sessionIndex, "snapshot").mockReturnValue([]);
    const c = await openClient("route-c5");
    expect((await subscribe({ client: "route-c5", topic: "sidebar", pageId: "A", on: true })).status).toBe(200);
    const first = await c.waitFor("sidebar", "A", "list");
    expect(first.data).toEqual({ kind: "snapshot", sessions: [] });
  });

  it("bad requests: 400 missing fields / unknown topic / no client param; 404 unknown client or session", async () => {
    await openClient("route-c6");
    expect((await subscribe({ client: "route-c6", topic: "sidebar", on: true })).status).toBe(400);
    expect((await subscribe({ client: "route-c6", topic: "sidebar", pageId: "A" })).status).toBe(400);
    expect((await subscribe({ client: "route-c6", topic: "nope", pageId: "A", on: true })).status).toBe(400);
    expect((await subscribe({ client: "ghost", topic: "sidebar", pageId: "A", on: true })).status).toBe(404);
    expect((await subscribe({ client: "route-c6", topic: "session:00000000-0000-4000-8000-000000000000", pageId: "A", on: true })).status).toBe(404);
    expect((await getStream(loopback("/api/stream") as any)).status).toBe(400);
  });
});
