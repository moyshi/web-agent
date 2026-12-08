/**
 * Tests: the browser's shared stream, browser side (lib/stream-router.ts —
 * the logic of the SharedWorker, and of a tab without one).
 *
 *  - one stream for many tabs; subscribes wait for the stream to open
 *  - frames go only to the port that subscribed topic + page id
 *  - a session subscription resumes from its last (non-transient) event id;
 *    takeOver is sent once, until the bootstrap came
 *  - stream reconnect → every subscription is sent again
 *  - end "stop" drops the subscription (not sent again), "retry" asks again
 *  - unsub / bye / stale ports → server told "off"; no ports → stream closed
 *  - a dropped port that pings again is told to resync
 *  - on → off → on reaches the server in order
 */

import { describe, expect, it } from "vitest";
import {
  RETRY_DELAY_MS,
  STALE_PORT_MS,
  StreamRouter,
  resumeEventId,
  trackTabEvent,
  type RouterMessage,
  type StreamFrame,
  type StreamHandlers,
  type SubscribeBody,
  type SubscribeParams,
} from "@/lib/stream-router";

function setup() {
  let now = 0;
  let opened = 0;
  let closed = 0;
  let handlers: StreamHandlers | null = null;
  const posts: SubscribeBody[] = [];
  const timers: Array<{ at: number; fn: () => void }> = [];
  let answer = (_b: SubscribeBody) => ({ ok: true, status: 200 });
  const router = new StreamRouter({
    clientId: "C",
    openStream: (_id, h) => {
      opened++;
      handlers = h;
      return { close: () => void closed++ };
    },
    postSubscribe: async (body) => {
      posts.push(body);
      return answer(body);
    },
    now: () => now,
    setTimeout: (fn, ms) => void timers.push({ at: now + ms, fn }),
  });
  const port = () => {
    const got: RouterMessage[] = [];
    return { got, post: (m: RouterMessage) => void got.push(m), events: () => got.filter((m) => m.kind === "event") };
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return {
    router,
    port,
    posts,
    flush,
    open: async () => {
      handlers!.onOpen();
      await flush();
    },
    error: () => handlers!.onError(),
    frame: (f: StreamFrame) => handlers!.onFrame(f),
    advance: async (ms: number) => {
      now += ms;
      for (const t of timers.splice(0)) if (t.at <= now) t.fn();
      await flush();
    },
    counts: () => ({ opened, closed }),
    answerWith: (fn: (b: SubscribeBody) => { ok: boolean; status: number }) => (answer = fn),
  };
}

describe("StreamRouter", () => {
  it("one stream for many tabs; subscribes are sent once it is open; status follows", async () => {
    const t = setup();
    const a = t.port();
    const b = t.port();
    t.router.handle(a, { kind: "sub", topic: "sidebar", pageId: "A" });
    t.router.handle(b, { kind: "sub", topic: "session:s", pageId: "B" });
    expect(t.counts().opened).toBe(1);
    expect(t.posts).toEqual([]);
    await t.open();
    expect(t.posts).toEqual([
      { client: "C", topic: "sidebar", pageId: "A", on: true },
      { client: "C", topic: "session:s", pageId: "B", on: true },
    ]);
    expect(a.got).toEqual([
      { kind: "status", topic: "sidebar", pageId: "A", status: "connecting" },
      { kind: "status", topic: "sidebar", pageId: "A", status: "connected" },
    ]);
    t.answerWith(() => ({ ok: false, status: 404 }));
    t.router.handle(a, { kind: "sub", topic: "session:x", pageId: "A" });
    await t.flush();
    expect(a.got.at(-1)).toEqual({ kind: "status", topic: "session:x", pageId: "A", status: "disconnected" });
  });

  it("routes each frame to the port of its topic + page id only", async () => {
    const t = setup();
    const a = t.port();
    const b = t.port();
    t.router.handle(a, { kind: "sub", topic: "sidebar", pageId: "A" });
    t.router.handle(b, { kind: "sub", topic: "sidebar", pageId: "B" });
    await t.open();
    t.frame({ topic: "sidebar", pageId: "B", type: "list", data: 1 });
    t.frame({ topic: "sidebar", pageId: "nobody", type: "list", data: 2 });
    expect(a.events()).toEqual([]);
    expect(b.events()).toEqual([{ kind: "event", topic: "sidebar", pageId: "B", type: "list", data: 1 }]);
  });

  it("stream reconnect: every subscription again — a session resumes from its last replayable event, takeOver only until the bootstrap", async () => {
    const t = setup();
    const a = t.port();
    t.router.handle(a, { kind: "sub", topic: "session:s", pageId: "A", takeOver: true });
    t.router.handle(a, { kind: "sub", topic: "sidebar", pageId: "A" });
    await t.open();
    expect(t.posts[0]).toMatchObject({ takeOver: true });
    t.frame({ topic: "session:s", pageId: "A", type: "session.bootstrap", data: { eventId: "e1" } });
    t.frame({ topic: "session:s", pageId: "A", type: "activity.append", data: { eventId: "e2" } });
    t.frame({ topic: "session:s", pageId: "A", type: "canvas.run_js", data: { eventId: "e3" } }); // transient
    t.posts.length = 0;

    t.error();
    expect(a.got.filter((m) => m.kind === "status").slice(-2).map((m) => (m as any).status)).toEqual(["disconnected", "disconnected"]);
    await t.open();
    expect(t.posts).toEqual([
      { client: "C", topic: "session:s", pageId: "A", on: true, lastEventId: "e2" },
      { client: "C", topic: "sidebar", pageId: "A", on: true },
    ]);
    expect(t.counts().opened).toBe(1); // the EventSource reconnects by itself
  });

  it('end "stop" (another page is live): passed on, dropped, not sent again on reconnect', async () => {
    const t = setup();
    const a = t.port();
    t.router.handle(a, { kind: "sub", topic: "session:s", pageId: "A" });
    await t.open();
    t.frame({ topic: "session:s", pageId: "A", type: "page.elsewhere", data: {} });
    t.frame({ topic: "session:s", pageId: "A", end: "stop" });
    expect(a.got.slice(-2).map((m) => m.kind)).toEqual(["event", "end"]);
    expect(t.router.stats().subscriptions).toBe(0);
    t.posts.length = 0;
    t.router.handle(a, { kind: "unsub", topic: "session:s", pageId: "A" }); // the tab's cleanup: nothing to tell
    t.error();
    await t.open();
    await t.flush();
    expect(t.posts).toEqual([]);
  });

  it('end "retry" (sidebar index failed): subscribes again after a delay', async () => {
    const t = setup();
    const a = t.port();
    t.router.handle(a, { kind: "sub", topic: "sidebar", pageId: "A" });
    await t.open();
    t.frame({ topic: "sidebar", pageId: "A", end: "retry" });
    t.posts.length = 0;
    await t.advance(RETRY_DELAY_MS);
    expect(t.posts).toEqual([{ client: "C", topic: "sidebar", pageId: "A", on: true }]);
  });

  it("unsub / bye tell the server off; no ports left → the stream closes; a new tab opens it again", async () => {
    const t = setup();
    const a = t.port();
    const b = t.port();
    t.router.handle(a, { kind: "sub", topic: "sidebar", pageId: "A" });
    t.router.handle(b, { kind: "sub", topic: "sidebar", pageId: "B" });
    await t.open();
    t.posts.length = 0;
    t.router.handle(a, { kind: "unsub", topic: "sidebar", pageId: "A" });
    t.router.handle(a, { kind: "bye" });
    t.router.handle(b, { kind: "bye" });
    await t.flush();
    expect(t.posts).toEqual([
      { client: "C", topic: "sidebar", pageId: "A", on: false },
      { client: "C", topic: "sidebar", pageId: "B", on: false },
    ]);
    expect(t.counts()).toEqual({ opened: 1, closed: 1 });
    expect(t.router.stats()).toEqual({ ports: 0, subscriptions: 0, streamOpen: false });

    t.router.handle(t.port(), { kind: "sub", topic: "sidebar", pageId: "C" });
    expect(t.counts().opened).toBe(2);
  });

  it("a port that stops pinging is dropped; when it speaks again it is told to resync", async () => {
    const t = setup();
    const a = t.port();
    const b = t.port();
    t.router.handle(a, { kind: "sub", topic: "sidebar", pageId: "A" });
    t.router.handle(b, { kind: "sub", topic: "sidebar", pageId: "B" });
    await t.open();
    t.posts.length = 0;
    await t.advance(STALE_PORT_MS - 1000);
    t.router.handle(b, { kind: "ping" });
    await t.advance(2000);
    t.router.sweep();
    await t.flush();
    expect(t.posts).toEqual([{ client: "C", topic: "sidebar", pageId: "A", on: false }]);
    expect(t.router.stats().ports).toBe(1);

    t.router.handle(a, { kind: "ping" });
    expect(a.got.at(-1)).toEqual({ kind: "resync" });
  });

  it("a dropped tab's resync resumes from its last event (the tab tracks it too), not a fresh bootstrap", async () => {
    const t = setup();
    const params: SubscribeParams = { topic: "session:s", pageId: "A", takeOver: true };
    // The tab side (stream-client dispatch): follows events, answers resync with its params.
    const tab = {
      post: (m: RouterMessage) => {
        if (m.kind === "event") trackTabEvent(params, m.type, m.data);
        if (m.kind === "resync") t.router.handle(tab, { kind: "sub", ...params });
      },
    };
    const other = t.port();
    t.router.handle(other, { kind: "sub", topic: "sidebar", pageId: "keep" }); // keeps the stream open
    t.router.handle(tab, { kind: "sub", ...params });
    await t.open();
    t.frame({ topic: "session:s", pageId: "A", type: "session.bootstrap", data: { eventId: "e1" } });
    t.frame({ topic: "session:s", pageId: "A", type: "activity.append", data: { eventId: "e5" } });
    t.frame({ topic: "session:s", pageId: "A", type: "canvas.run_js", data: { eventId: "t9" } }); // transient
    expect(params).toEqual({ topic: "session:s", pageId: "A", takeOver: undefined, lastEventId: "e5" });

    await t.advance(STALE_PORT_MS + 1000);
    t.router.handle(other, { kind: "ping" });
    t.router.sweep(); // frozen tab dropped: the router forgets e5
    await t.flush();
    t.posts.length = 0;
    t.router.handle(tab, { kind: "ping" }); // → resync → sub with the tab's params
    await t.flush();
    expect(t.posts).toEqual([{ client: "C", topic: "session:s", pageId: "A", on: true, lastEventId: "e5" }]);
  });

  it("resumeEventId: session topics only, never a transient event", () => {
    expect(resumeEventId("session:s", "activity.append", { eventId: "e1" })).toBe("e1");
    expect(resumeEventId("sidebar", "snapshot", { eventId: "e1" })).toBeUndefined();
    expect(resumeEventId("session:s", "page.taken_over", { eventId: "e1" })).toBeUndefined();
    expect(resumeEventId("session:s", "activity.append", null)).toBeUndefined();
  });

  it("on → off → on (a quick remount) reaches the server in that order", async () => {
    const t = setup();
    const a = t.port();
    t.router.handle(a, { kind: "ping" });
    t.router.handle(t.port(), { kind: "sub", topic: "sidebar", pageId: "other" }); // opens the stream
    await t.open();
    const order: string[] = [];
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The first request is slow: the next ones must not overtake it.
    (t.router as any).deps.postSubscribe = async (b: SubscribeBody) => {
      if (calls++ === 0) await gate;
      order.push(b.on ? "on" : "off");
      return { ok: true, status: 200 };
    };
    t.router.handle(a, { kind: "sub", topic: "sidebar", pageId: "A" });
    await t.flush();
    t.router.handle(a, { kind: "unsub", topic: "sidebar", pageId: "A" });
    t.router.handle(a, { kind: "sub", topic: "sidebar", pageId: "A" });
    await t.flush();
    expect(order).toEqual([]);
    release();
    for (let i = 0; i < 5; i++) await t.flush();
    expect(order).toEqual(["on", "off", "on"]);
  });
});