"use client";

/**
 * A tab's link to the browser's shared event stream (lib/stream-router.ts).
 * With SharedWorker: one stream for all tabs (lib/stream-worker.ts). Without
 * it: this tab runs its own router and stream — like a stream per tab.
 *
 * subscribeStream() is the only API: the session page (session:<id>) and
 * the sidebar (sidebar) use it. Returns the unsubscribe.
 */

import { pageId as currentPageId } from "@/app/session/[id]/hooks/page-id";
import {
  PING_INTERVAL_MS,
  StreamRouter,
  browserRouterDeps,
  subscriptionKey,
  trackTabEvent,
  type RouterMessage,
  type StreamEnd,
  type SubStatus,
  type SubscribeParams,
  type TabMessage,
} from "./stream-router";

export interface StreamHandlers {
  onEvent: (type: string, data: unknown) => void;
  onStatus?: (status: SubStatus) => void;
  onEnd?: (end: StreamEnd) => void;
}

interface Entry {
  params: SubscribeParams;
  handlers: StreamHandlers;
}

const entries = new Map<string, Entry>();
let send: ((msg: TabMessage) => void) | null = null;

function dispatch(msg: RouterMessage): void {
  if (msg.kind === "resync") {
    for (const e of entries.values()) send?.({ kind: "sub", ...e.params });
    return;
  }
  const entry = entries.get(subscriptionKey(msg.topic, msg.pageId));
  if (!entry) return;
  if (msg.kind === "event") {
    trackTabEvent(entry.params, msg.type, msg.data);
    entry.handlers.onEvent(msg.type, msg.data);
  }
  else if (msg.kind === "status") entry.handlers.onStatus?.(msg.status);
  else if (msg.kind === "end") entry.handlers.onEnd?.(msg.end);
}

function connect(): (msg: TabMessage) => void {
  if (send) return send;
  let post: (msg: TabMessage) => void;
  if (typeof SharedWorker !== "undefined") {
    const worker = new SharedWorker(new URL("./stream-worker.ts", import.meta.url), { name: "web-agent-stream" });
    worker.port.onmessage = (e: MessageEvent<RouterMessage>) => dispatch(e.data);
    worker.port.start();
    post = (msg) => worker.port.postMessage(msg);
  } else {
    const router = new StreamRouter(browserRouterDeps());
    const tab = { post: dispatch };
    post = (msg) => router.handle(tab, msg);
  }
  send = post;
  setInterval(() => post({ kind: "ping" }), PING_INTERVAL_MS);
  // Leaving (close, reload, navigation away): the router drops this tab now.
  window.addEventListener("pagehide", () => post({ kind: "bye" }));
  // Back from bfcache: subscribe again.
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) for (const entry of entries.values()) post({ kind: "sub", ...entry.params });
  });
  return post;
}

/**
 * Subscribes a topic for this page (default: this tab's page id). The
 * topic's first events (bootstrap / snapshot) arrive through onEvent.
 */
export function subscribeStream(
  params: Omit<SubscribeParams, "pageId"> & { pageId?: string },
  handlers: StreamHandlers
): () => void {
  const full: SubscribeParams = { ...params, pageId: params.pageId ?? currentPageId() };
  const key = subscriptionKey(full.topic, full.pageId);
  const entry: Entry = { params: full, handlers };
  entries.set(key, entry);
  const post = connect();
  post({ kind: "sub", ...full });
  return () => {
    if (entries.get(key) !== entry) return;
    entries.delete(key);
    post({ kind: "unsub", topic: full.topic, pageId: full.pageId });
  };
}
