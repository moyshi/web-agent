/**
 * The browser side of the shared event stream (server: transport/stream-hub.ts).
 *
 * ONE StreamRouter per browser — in a SharedWorker (lib/stream-worker.ts),
 * or in the tab itself where SharedWorker is missing (lib/stream-client.ts).
 * It owns the only EventSource (/api/stream?client=…) and routes each frame
 * to the tab ("port") that subscribed its topic + page id.
 *
 *  - A tab subscribes / unsubscribes topics; the router asks the server
 *    (POST /api/stream/subscribe), one request at a time per subscription,
 *    so on → off → on (a quick remount) reaches the server in order.
 *  - When the stream (re)opens every subscription is sent again: a session
 *    resumes from its last event id (else a fresh bootstrap), the sidebar
 *    gets a fresh snapshot.
 *  - An `end` frame: the server dropped the subscription — "stop" (another
 *    page is live: stay off until the tab subscribes again, Move here) or
 *    "retry" (ask again in a few seconds).
 *  - Tabs ping (~20 s) and say "bye" on pagehide; a port silent for
 *    STALE_PORT_MS is dropped (sweep). No ports left → the stream closes.
 *    A dropped port that speaks again is told to resync (send its
 *    subscriptions again).
 *
 * Pure: the EventSource, fetch and timers come in through RouterDeps.
 */

export type StreamEnd = "stop" | "retry";
export type SubStatus = "connecting" | "connected" | "disconnected";

/** A frame on the stream (transport/stream-hub.ts StreamFrame). */
export interface StreamFrame {
  topic: string;
  pageId: string;
  type?: string;
  data?: unknown;
  end?: StreamEnd;
}

export interface SubscribeParams {
  topic: string;
  pageId: string;
  /** Session topics: "Move here". Cleared once the bootstrap arrived. */
  takeOver?: boolean;
  /** Session topics: resume after this event. */
  lastEventId?: string;
}

/** tab → router */
export type TabMessage =
  | ({ kind: "sub" } & SubscribeParams)
  | { kind: "unsub"; topic: string; pageId: string }
  | { kind: "ping" }
  | { kind: "bye" };

/** router → tab */
export type RouterMessage =
  | { kind: "event"; topic: string; pageId: string; type: string; data: unknown }
  | { kind: "end"; topic: string; pageId: string; end: StreamEnd }
  | { kind: "status"; topic: string; pageId: string; status: SubStatus }
  | { kind: "resync" };

export interface RouterPort {
  post: (msg: RouterMessage) => void;
}

export interface StreamHandlers {
  onOpen: () => void;
  onFrame: (frame: StreamFrame) => void;
  onError: () => void;
}

export interface RouterDeps {
  clientId: string;
  /** Opens /api/stream?client=…; reconnects by itself (onOpen again). */
  openStream: (clientId: string, handlers: StreamHandlers) => { close: () => void };
  /** POST /api/stream/subscribe. Rejects on a network error. */
  postSubscribe: (body: SubscribeBody) => Promise<{ ok: boolean; status: number }>;
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => void;
}

export interface SubscribeBody {
  client: string;
  topic: string;
  pageId: string;
  on: boolean;
  takeOver?: boolean;
  lastEventId?: string;
}

/** Session events that are never in the server's replay buffer: not a resume point. */
export const TRANSIENT_EVENT_TYPES: ReadonlySet<string> = new Set(["canvas.run_js", "page.elsewhere", "page.taken_over"]);

export const SESSION_TOPIC_PREFIX = "session:";
export const SIDEBAR_TOPIC = "sidebar";
export const PING_INTERVAL_MS = 20_000;
/** Background tabs' timers may run only once a minute: allow for that. */
export const STALE_PORT_MS = 90_000;
export const RETRY_DELAY_MS = 3_000;

export const subscriptionKey = (topic: string, pageId: string) => `${topic}\n${pageId}`;

/** The event id a session subscription resumes after, when this event is one (else undefined). */
export function resumeEventId(topic: string, type: string, data: unknown): string | undefined {
  if (!topic.startsWith(SESSION_TOPIC_PREFIX) || TRANSIENT_EVENT_TYPES.has(type)) return undefined;
  const eventId = (data as { eventId?: unknown } | null)?.eventId;
  return typeof eventId === "string" && eventId ? eventId : undefined;
}

/**
 * The TAB's copy of a subscription follows its events the same way the
 * router's does: the router forgets a port it dropped (stale sweep, "bye"
 * before a bfcache restore), and the tab's resync / pageshow `sub` must
 * then carry the resume point itself, or the server sends a full bootstrap.
 */
export function trackTabEvent(params: SubscribeParams, type: string, data: unknown): void {
  const resume = resumeEventId(params.topic, type, data);
  if (resume) params.lastEventId = resume;
  // Moved here: a later resync must not take the session again.
  if (type === "session.bootstrap") params.takeOver = undefined;
}

interface Subscription extends SubscribeParams {
  port: RouterPort;
}

interface PortState {
  lastSeen: number;
  keys: Set<string>;
}

export class StreamRouter {
  private ports = new Map<RouterPort, PortState>();
  private subs = new Map<string, Subscription>();
  private stream: { close: () => void } | null = null;
  private open = false;
  private queues = new Map<string, Promise<void>>();

  constructor(private readonly deps: RouterDeps) {}

  public handle(port: RouterPort, msg: TabMessage): void {
    if (msg.kind === "bye") {
      this.dropPort(port);
      return;
    }
    let state = this.ports.get(port);
    if (!state) {
      state = { lastSeen: 0, keys: new Set() };
      this.ports.set(port, state);
      // A port we dropped (silent too long) is back: it sends its subscriptions again.
      if (msg.kind === "ping") port.post({ kind: "resync" });
    }
    state.lastSeen = this.deps.now();

    if (msg.kind === "sub") {
      const key = subscriptionKey(msg.topic, msg.pageId);
      const old = this.subs.get(key);
      if (old && old.port !== port) this.ports.get(old.port)?.keys.delete(key);
      const sub: Subscription = { topic: msg.topic, pageId: msg.pageId, takeOver: msg.takeOver, lastEventId: msg.lastEventId, port };
      this.subs.set(key, sub);
      state.keys.add(key);
      port.post({ kind: "status", topic: sub.topic, pageId: sub.pageId, status: "connecting" });
      if (this.open) this.sendOn(key, sub);
      else this.ensureStream();
    } else if (msg.kind === "unsub") {
      const key = subscriptionKey(msg.topic, msg.pageId);
      if (this.subs.get(key)?.port !== port) return;
      this.removeSub(key);
      this.maybeClose();
    }
  }

  /** Drops ports that stopped pinging (closed without pagehide, crashed). */
  public sweep(): void {
    const cutoff = this.deps.now() - STALE_PORT_MS;
    for (const [port, state] of [...this.ports]) if (state.lastSeen < cutoff) this.dropPort(port);
  }

  /** Tests / diagnostics. */
  public stats(): { ports: number; subscriptions: number; streamOpen: boolean } {
    return { ports: this.ports.size, subscriptions: this.subs.size, streamOpen: this.stream !== null };
  }

  // ------------------------------------------------------------ stream

  private ensureStream(): void {
    if (this.stream) return;
    this.stream = this.deps.openStream(this.deps.clientId, {
      onOpen: () => {
        this.open = true;
        for (const [key, sub] of this.subs) this.sendOn(key, sub);
      },
      onFrame: (frame) => this.route(frame),
      onError: () => {
        this.open = false;
        for (const sub of this.subs.values()) this.status(sub, "disconnected");
      },
    });
  }

  private maybeClose(): void {
    if (this.ports.size > 0 || !this.stream) return;
    this.stream.close();
    this.stream = null;
    this.open = false;
  }

  private route(frame: StreamFrame): void {
    const key = subscriptionKey(frame.topic, frame.pageId);
    const sub = this.subs.get(key);
    if (!sub) return;
    if (frame.end) {
      sub.port.post({ kind: "end", topic: sub.topic, pageId: sub.pageId, end: frame.end });
      if (frame.end === "stop") {
        this.removeSub(key, false);
      } else {
        this.deps.setTimeout(() => {
          if (this.subs.get(key) === sub && this.open) this.sendOn(key, sub);
        }, RETRY_DELAY_MS);
      }
      return;
    }
    if (!frame.type) return;
    if (sub.topic.startsWith(SESSION_TOPIC_PREFIX)) {
      const resume = resumeEventId(sub.topic, frame.type, frame.data);
      if (resume) sub.lastEventId = resume;
      if (frame.type === "session.bootstrap") sub.takeOver = false;
    }
    sub.port.post({ kind: "event", topic: sub.topic, pageId: sub.pageId, type: frame.type, data: frame.data });
  }

  // ------------------------------------------------------------ subscriptions

  private dropPort(port: RouterPort): void {
    const state = this.ports.get(port);
    if (!state) return;
    this.ports.delete(port);
    for (const key of state.keys) if (this.subs.get(key)?.port === port) this.removeSub(key);
    this.maybeClose();
  }

  /** `tellServer` = false when the server already dropped it (end frame). */
  private removeSub(key: string, tellServer = true): void {
    const sub = this.subs.get(key);
    if (!sub) return;
    this.subs.delete(key);
    this.ports.get(sub.port)?.keys.delete(key);
    if (tellServer && this.open) {
      this.enqueue(key, () => this.deps.postSubscribe({ client: this.deps.clientId, topic: sub.topic, pageId: sub.pageId, on: false }));
    }
  }

  private sendOn(key: string, sub: Subscription): void {
    this.enqueue(key, async () => {
      if (this.subs.get(key) !== sub) return; // unsubscribed meanwhile
      const body: SubscribeBody = { client: this.deps.clientId, topic: sub.topic, pageId: sub.pageId, on: true };
      if (sub.takeOver) body.takeOver = true;
      if (sub.lastEventId) body.lastEventId = sub.lastEventId;
      const res = await this.deps.postSubscribe(body);
      if (this.subs.get(key) === sub) this.status(sub, res.ok ? "connected" : "disconnected");
    });
  }

  private status(sub: Subscription, status: SubStatus): void {
    sub.port.post({ kind: "status", topic: sub.topic, pageId: sub.pageId, status });
  }

  /** One request at a time per subscription, in order. */
  private enqueue(key: string, task: () => Promise<unknown>): void {
    const run = (this.queues.get(key) ?? Promise.resolve())
      .then(task)
      .then(
        () => {},
        () => {
          // network error: the stream's reconnect sends the subscription again
          const sub = this.subs.get(key);
          if (sub) this.status(sub, "disconnected");
        }
      );
    this.queues.set(key, run);
    void run.then(() => {
      if (this.queues.get(key) === run) this.queues.delete(key);
    });
  }
}

// ------------------------------------------------------------ browser deps

function newId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/** The real EventSource / fetch / timers (SharedWorker or tab). */
export function browserRouterDeps(): RouterDeps {
  return {
    clientId: newId(),
    openStream(clientId, handlers) {
      let es: EventSource | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let closed = false;
      const connect = () => {
        es = new EventSource(`/api/stream?client=${encodeURIComponent(clientId)}`);
        es.onopen = () => handlers.onOpen();
        es.onmessage = (e: MessageEvent) => {
          try {
            handlers.onFrame(JSON.parse(e.data) as StreamFrame);
          } catch (err) {
            console.error("[stream] bad frame", err);
          }
        };
        es.onerror = () => {
          handlers.onError();
          // CONNECTING: the browser reconnects by itself. CLOSED: we do.
          if (es?.readyState === EventSource.CLOSED && !closed) {
            timer = setTimeout(() => !closed && connect(), RETRY_DELAY_MS);
          }
        };
      };
      connect();
      return {
        close() {
          closed = true;
          if (timer) clearTimeout(timer);
          es?.close();
        },
      };
    },
    async postSubscribe(body) {
      const res = await fetch("/api/stream/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { ok: res.ok, status: res.status };
    },
    now: () => Date.now(),
    setTimeout: (fn, ms) => void setTimeout(fn, ms),
  };
}
