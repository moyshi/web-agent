"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import { screenStore } from "@/renderer/screen-store";
import { CanvasMessageQueue, type CanvasChannel } from "@/renderer/canvas-channel";
import type { BoxStatePayload, RunJsRequestPayload, RunJsResult } from "@/protocol";
import { pageId } from "./page-id";

/**
 * Bidirectional canvas bridge, parent side.
 *
 * iframe → parent (window "message" listener):
 *   canvas.register_screen → screenStore.register
 *   canvas.goto            → restore cached screen + screenStore.goTo
 *   canvas.viewport        → POST /api/canvas/viewport (server-side debounced)
 *   canvas.boxes_request   → reply box.state {boxes} (portal boxes; main iframe remounted)
 *   (submit/viewport relayed from a box carry `box` → routed to that box agent)
 *   canvas.submit          → POST /api/canvas/submit — the ONLY submit fetch;
 *                            the runtime no longer direct-fetches, so a
 *                            submit fires exactly once (dedupe hack retired);
 *                            onSubmitted() fires once the server accepted it
 *
 *   canvas.ready           → channel.markReady() (flushes buffered messages)
 *   canvas.state_patch     → POST /api/canvas/state (canvas.setState → state.json,
 *                            no reload; relayed from a box it carries `box`)
 *
 * parent → iframe: postToCanvas(msg) goes through a CanvasMessageQueue
 * (D12): buffered until the CURRENT iframe posts canvas.ready, reset by
 * LiveCanvasFrame whenever it (re)mounts the iframe (every save is a full
 * reload). Messages: box.state, restore_screen (goto), run_js and
 * canvas.pending_clear (unlocks a submit's pending text: turn ended without
 * a save, or the server refused the submit). Activity/status stay in the page.
 *
 * run_js (canvas tool): SSE canvas.run_js → runJs() waits for the newest
 * page (channel.whenReady), posts {type:"run_js"} and POSTs the page's
 * canvas.run_js_result to /api/canvas/run-js.
 *
 * One live page per session: every POST carries this page's id, and while
 * the page is not live (isLive false) the canvas's submits, state saves and
 * viewport reports are dropped (the server would refuse them anyway).
 */

export interface UseCanvasBridgeOptions {
  sessionId: string;
  /** A slide click (canvas.submit) was accepted by the server (→ "✓ Sent" toast). */
  onSubmitted?: () => void;
  /** Portal boxes: current box states, replayed to a (re)mounted main iframe. */
  getBoxes?: () => BoxStatePayload[];
  /** canvas.setState of the MAIN canvas was saved: its full new state. */
  onMainStateSaved?: (state: Record<string, unknown>) => void;
  /** False while another page is the session's live page. */
  isLive?: () => boolean;
}

function mainCanvasFrame(): HTMLIFrameElement | null {
  return document.querySelector<HTMLIFrameElement>("iframe[data-canvas-frame='true']");
}

export function useCanvasBridge({ sessionId, onSubmitted, getBoxes, onMainStateSaved, isLive }: UseCanvasBridgeOptions) {
  const onSubmittedRef = useRef(onSubmitted);
  const getBoxesRef = useRef(getBoxes);
  const onMainStateSavedRef = useRef(onMainStateSaved);
  const isLiveRef = useRef(isLive);

  useEffect(() => {
    onSubmittedRef.current = onSubmitted;
    getBoxesRef.current = getBoxes;
    onMainStateSavedRef.current = onMainStateSaved;
    isLiveRef.current = isLive;
  });

  const channel = useMemo(
    () =>
      new CanvasMessageQueue((message) => {
        mainCanvasFrame()?.contentWindow?.postMessage(message, "*");
      }),
    []
  );

  const postToCanvas = useCallback((message: unknown) => channel.post(message), [channel]);

  // canvas.setState saves, chained so they reach the server in order.
  const statePosts = useRef<Promise<void>>(Promise.resolve());

  // run_js: requestId → resolver of the reply from the main iframe runtime.
  const runJsPending = useRef(new Map<string, (result: RunJsResult) => void>());

  /**
   * SSE canvas.run_js → run in this page's canvas and POST the reply. Waits
   * for the newest page generation (main: revision ≥ payload.revision; a
   * box: the main page is ready, the runtime waits for the box frame).
   * Nothing is posted when it runs out of time — the server answers
   * "timed out" itself.
   */
  const runJs = useCallback(
    async (req: RunJsRequestPayload) => {
      const deadline = Date.now() + Math.max(0, req.timeoutMs);
      const result = await runJsInCanvas(channel, runJsPending.current, req, deadline);
      if (!result) return;
      try {
        await fetch("/api/canvas/run-js", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, pageId: pageId(), requestId: req.requestId, result }),
        });
      } catch (err) {
        console.error("Failed to post run_js result:", err);
      }
    },
    [channel, sessionId]
  );

  useEffect(() => {
    const handleCanvasMessage = async (e: MessageEvent) => {
      // Ready handshake: only the CURRENT main iframe can open the channel.
      if (e.data && e.data.type === "canvas.ready") {
        const frame = mainCanvasFrame();
        if (frame && e.source === frame.contentWindow) channel.markReady();
        return;
      }

      // run_js reply (main page, or a box relayed by the main runtime).
      if (e.data && e.data.type === "canvas.run_js_result") {
        const frame = mainCanvasFrame();
        if (!frame || e.source !== frame.contentWindow) return;
        const resolve = runJsPending.current.get(String(e.data.id));
        if (resolve) {
          runJsPending.current.delete(String(e.data.id));
          resolve(e.data.result as RunJsResult);
        }
        return;
      }

      // canvas.setState in the main page (or a box, relayed by the main
      // runtime) → save it. One POST at a time, in order.
      if (e.data && e.data.type === "canvas.state_patch") {
        const frame = mainCanvasFrame();
        if (!frame || e.source !== frame.contentWindow) return;
        if (isLiveRef.current && !isLiveRef.current()) return;
        const box = typeof e.data.box === "string" && e.data.box ? e.data.box : undefined;
        const body = JSON.stringify({
          sessionId,
          pageId: pageId(),
          ...(box ? { box } : {}),
          patch: e.data.patch,
        });
        statePosts.current = statePosts.current.then(async () => {
          const state = await postCanvasState(body);
          // A later remount of the main canvas starts from the saved state.
          if (state && !box) onMainStateSavedRef.current?.(state);
        });
        return;
      }

      if (e.data && e.data.type === "canvas.register_screen") {
        screenStore.register(e.data.screenId, { html: e.data.html });
        return;
      }

      if (e.data && e.data.type === "canvas.goto") {
        const cached = screenStore.get(e.data.screenId);
        if (cached && cached.html) {
          postToCanvas({ type: "restore_screen", html: cached.html });
          screenStore.goTo(e.data.screenId);
        }
        return;
      }

      // Portal boxes: the main iframe (re)mounted and asks which boxes are live.
      if (e.data && e.data.type === "canvas.boxes_request") {
        postToCanvas({ type: "box.state", boxes: getBoxesRef.current?.() ?? [] });
        return;
      }

      // Viewport awareness: iframe reports its live size so the agent learns
      // the actual screen it is rendering into.
      if (e.data && e.data.type === "canvas.viewport") {
        if (isLiveRef.current && !isLiveRef.current()) return;
        const width = Number(e.data.width);
        const height = Number(e.data.height);
        const effectiveSessionId = sessionId || e.data.sessionId;
        // Box viewports arrive relayed by the main runtime, tagged with
        // `box` (+ `hidden` when the box is display:none — size may be 0).
        const box = typeof e.data.box === "string" ? e.data.box : undefined;
        const hidden = box ? e.data.hidden === true : false;
        const sized = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
        if (effectiveSessionId && (sized || hidden)) {
          fetch("/api/canvas/viewport", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId: effectiveSessionId,
              width: sized ? width : 0,
              height: sized ? height : 0,
              ...(box ? { box, hidden } : {}),
            }),
          }).catch(() => {});
        }
        return;
      }

      if (e.data && e.data.type === "canvas.submit") {
        // The page shows the pending text until the agent answers; a submit
        // the server did not take must unlock it again.
        const box = typeof e.data.box === "string" && e.data.box ? e.data.box : undefined;
        const unlock = () => postToCanvas(pendingClearMessage(box));
        if (isLiveRef.current && !isLiveRef.current()) {
          unlock();
          return;
        }
        try {
          const rawPayload = e.data.payload;
          const payloadObj =
            typeof rawPayload === "object" && rawPayload !== null
              ? { ...rawPayload }
              : { action: String(rawPayload || "submit") };
          const effectiveSessionId = sessionId || payloadObj.sessionId;
          if (effectiveSessionId) {
            payloadObj.sessionId = effectiveSessionId;
          }
          // Relayed from a sub-agent box → routes to that box agent (decision #7).
          if (typeof e.data.box === "string" && e.data.box) {
            payloadObj.box = e.data.box;
          }
          payloadObj.pageId = pageId();
          // The button's pending text: a page opened mid-turn shows the same lock.
          if (typeof e.data.pending === "string") payloadObj.pendingText = e.data.pending;
          const res = await fetch("/api/canvas/submit", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payloadObj),
          });
          if (res.ok) onSubmittedRef.current?.();
          else unlock();
        } catch (err) {
          console.error("Failed to post canvas submit:", err);
          unlock();
        }
      }
    };

    window.addEventListener("message", handleCanvasMessage);
    return () => {
      window.removeEventListener("message", handleCanvasMessage);
    };
  }, [sessionId, postToCanvas, channel]);

  return { postToCanvas, channel, runJs };
}

/** POST /api/canvas/state → the saved full state; a failure is logged in the page console (never thrown). */
async function postCanvasState(body: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch("/api/canvas/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    const data = (await res.json().catch(() => ({}))) as { state?: Record<string, unknown>; error?: string };
    if (!res.ok) {
      console.error("canvas.setState was not saved:", data.error ?? res.status);
      return null;
    }
    return data.state ?? null;
  } catch (err) {
    console.error("canvas.setState was not saved:", err);
    return null;
  }
}

/** Locks a canvas page with a waiting submit's pending text (a page opened mid-turn). */
export function pendingShowMessage(text: string, box?: string): { type: "canvas.pending_show"; text: string; box?: string } {
  return box ? { type: "canvas.pending_show", text, box } : { type: "canvas.pending_show", text };
}

/**
 * Unlocks a canvas page that shows a submit's pending text (runtime.js):
 * main when `box` is absent, else that box (relayed by the main runtime).
 */
export function pendingClearMessage(box?: string): { type: "canvas.pending_clear"; box?: string } {
  return box ? { type: "canvas.pending_clear", box } : { type: "canvas.pending_clear" };
}

/**
 * Runs one request in the current canvas page. Resolves with the page's
 * reply, or null when it ran out of time (page never ready / the
 * page reloaded mid-run and the reply never came).
 */
export async function runJsInCanvas(
  channel: CanvasChannel,
  pending: Map<string, (result: RunJsResult) => void>,
  req: RunJsRequestPayload,
  deadline: number
): Promise<RunJsResult | null> {
  try {
    // Main: wait for the newest saved page; a box: any ready main page
    // (the runtime itself waits for the box frame at req.revision).
    await channel.whenReady(req.box ? 0 : req.revision, deadline - Date.now());
  } catch {
    return null;
  }
  return new Promise<RunJsResult | null>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(req.requestId);
      resolve(null);
    }, Math.max(0, deadline - Date.now()));
    pending.set(req.requestId, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
    channel.post({
      type: "run_js",
      id: req.requestId,
      code: req.code,
      ...(req.box ? { box: req.box, revision: req.revision } : {}),
      timeoutMs: Math.max(0, deadline - Date.now()),
    });
  });
}