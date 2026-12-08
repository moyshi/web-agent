/**
 * Transport Layer: ONE event stream per browser (GET /api/stream?client=…),
 * shared by all its tabs (a SharedWorker owns it — lib/stream-worker.ts).
 * Browsers allow ~6 connections per host; a stream per tab per feed ran out
 * of them with a few tabs open.
 *
 * A tab subscribes topics on the client's stream (POST /api/stream/subscribe):
 * "sidebar" or "session:<id>", each for its page id. Every frame names the
 * topic and page id it is for, so the browser routes it to that tab, and the
 * one-live-page rule (per page id) works as with a stream per page.
 *
 * Frames are unnamed SSE messages: `data: {"topic","pageId","type","data"}`,
 * or `{"topic","pageId","end"}` when the server ends that subscription:
 * "stop" = stay off (another page is live), "retry" = subscribe again later.
 */

export type StreamEnd = "stop" | "retry";

export interface StreamFrame {
  topic: string;
  pageId: string;
  type?: string;
  data?: unknown;
  end?: StreamEnd;
}

export function formatStreamFrame(frame: StreamFrame): string {
  return `data: ${JSON.stringify(frame)}\n\n`;
}

/** The client's open stream (transport/events-stream.ts createSseStream). */
export interface ClientPipe {
  sendRaw: (text: string) => boolean;
}

/** One subscription's end of the pipe. */
export interface TopicSink {
  send: (type: string, data: unknown) => boolean;
  /** The server ends this subscription (one `end` frame; then stop(false)). */
  end: (how: StreamEnd) => void;
  isClosed: () => boolean;
}

/** Stops a subscription's feed. `gone` = the page went away, not a server-side end. */
export type StopFeed = (gone: boolean) => void;

interface Subscription {
  closed: boolean;
  stop?: StopFeed;
}

interface Client {
  pipe: ClientPipe;
  subs: Map<string, Subscription>;
}

const subKey = (topic: string, pageId: string) => `${topic}\n${pageId}`;

export class StreamHub {
  private clients = new Map<string, Client>();

  /**
   * The client's stream opened. A stream already open under the same id (a
   * reconnect the server had not noticed yet) is replaced. Returns the
   * close handler for this stream: every subscription on it stops.
   */
  public attach(clientId: string, pipe: ClientPipe): StopFeed {
    const client: Client = { pipe, subs: new Map() };
    const prev = this.clients.get(clientId);
    this.clients.set(clientId, client);
    if (prev) this.stopAll(prev, true);
    return (gone) => {
      if (this.clients.get(clientId) === client) this.clients.delete(clientId);
      this.stopAll(client, gone);
    };
  }

  public has(clientId: string): boolean {
    return this.clients.has(clientId);
  }

  /**
   * Subscribes `topic` for `pageId` on the client's stream. `start` sends the
   * first events (snapshot) through the sink and returns the feed's stop.
   * The same subscription made again (re-subscribe after a reconnect, Move
   * here) replaces the old one, which stops first. False = unknown client.
   */
  public subscribe(clientId: string, topic: string, pageId: string, start: (sink: TopicSink) => StopFeed): boolean {
    const client = this.clients.get(clientId);
    if (!client) return false;
    const key = subKey(topic, pageId);
    const prev = client.subs.get(key);
    if (prev) this.stop(client, key, prev, true);

    const sub: Subscription = { closed: false };
    client.subs.set(key, sub);
    const sink: TopicSink = {
      send: (type, data) => !sub.closed && client.pipe.sendRaw(formatStreamFrame({ topic, pageId, type, data })),
      end: (how) => {
        if (sub.closed) return;
        client.pipe.sendRaw(formatStreamFrame({ topic, pageId, end: how }));
        this.stop(client, key, sub, false);
      },
      isClosed: () => sub.closed,
    };
    const stop = start(sink);
    if (sub.closed) stop(false); // ended while starting
    else sub.stop = stop;
    return true;
  }

  /** The tab left the topic (navigation, tab closed): the page went away. */
  public unsubscribe(clientId: string, topic: string, pageId: string): boolean {
    const client = this.clients.get(clientId);
    const key = subKey(topic, pageId);
    const sub = client?.subs.get(key);
    if (!client || !sub) return false;
    this.stop(client, key, sub, true);
    return true;
  }

  /** Tests / diagnostics. */
  public stats(): { clients: number; subscriptions: number } {
    let subscriptions = 0;
    for (const c of this.clients.values()) subscriptions += c.subs.size;
    return { clients: this.clients.size, subscriptions };
  }

  private stop(client: Client, key: string, sub: Subscription, gone: boolean): void {
    if (sub.closed) return;
    sub.closed = true;
    if (client.subs.get(key) === sub) client.subs.delete(key);
    const stop = sub.stop;
    sub.stop = undefined;
    stop?.(gone);
  }

  private stopAll(client: Client, gone: boolean): void {
    for (const [key, sub] of [...client.subs]) this.stop(client, key, sub, gone);
  }
}

// One hub per server process (route modules may be bundled separately).
const globalForHub = globalThis as unknown as { __webAgentStreamHub?: StreamHub };
export const defaultStreamHub = (globalForHub.__webAgentStreamHub ??= new StreamHub());
