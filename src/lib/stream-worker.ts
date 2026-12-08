/**
 * SharedWorker: the browser's ONE event stream, shared by all tabs of this
 * origin (lib/stream-router.ts does the routing). Loaded by
 * lib/stream-client.ts via `new SharedWorker(new URL(...))` (bundled by webpack).
 */

import { StreamRouter, browserRouterDeps, type RouterPort, type TabMessage } from "./stream-router";

const router = new StreamRouter(browserRouterDeps());

const scope = self as unknown as { onconnect: ((e: MessageEvent) => void) | null };
scope.onconnect = (e: MessageEvent) => {
  const port = e.ports[0];
  const tab: RouterPort = { post: (msg) => port.postMessage(msg) };
  port.onmessage = (ev: MessageEvent<TabMessage>) => router.handle(tab, ev.data);
  port.start();
};

setInterval(() => router.sweep(), 30_000);
