"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import { screenStore } from "@/renderer/screen-store";
import { CanvasMessageQueue, type CanvasChannel } from "@/renderer/canvas-channel";
import type { BoxStatePayload, RunJsRequestPayload, RunJsResult } from "@/protocol";
import { pageId } from "./page-id";
import { moveSentBubbles, parseSentMoves, parseSentTexts, showSentBubbles } from "../sent-bubbles";

/**
 * Bidirectional canvas bridge, parent side.
 *
 * iframe → parent (window "message" listener; only the CURRENT main iframe
 * is heard — box pages reach us relayed by the main runtime):
 *   canvas.register_screen → screenStore.register
 *   canvas.goto            → restore_screen with the cached screen
 *   canvas.viewport        → POST /api/canvas/viewport (server-side debounced)
 *   canvas.boxes_request   → reply box.state {boxes} (portal boxes; main iframe remounted)
 *   (submit/viewport relayed from a box carry `box` → routed to that box agent)
 *   canvas.submit          → POST /api/canvas/submit — the ONLY submit fetch;
 *                            the runtime no longer direct-fetches, so a
 *                            submit fires exactly once (dedupe hack retired);
 *                            onSubmitted() fires once the server accepted it;
 *                            its `sent` typed texts float above their boxes
 *                            (sent-bubbles.ts, drawn over the iframe)
 *   canvas.sent_move       → those boxes moved (page resized): bubbles follow
 *   canvas.shortcut        → Ctrl+B / Ctrl+Alt+B typed in the canvas: replayed
 *                            as a keydown on this window (panel toggles)
 *
 *   canvas.shell_stop      → POST /api/sessions/<id>/background-tasks/stop (■ in a terminal box)
 *   canvas.ready           → channel.markReady() (flushes buffered messages)
 *   canvas.state_patch     → POST /api/canvas/state (canvas.setState → state.json,
 *                            no reload; relayed from a box it carries `box`)
 *
 * parent → iframe: postToCanvas(msg) goes through a CanvasMessageQueue
 * (D12): buffered until the CURRENT iframe posts canvas.ready, reset by
 * LiveCanvasFrame whenever it (re)mounts the iframe (every save is a full
 * reload). Messages: box.state, restore_screen (goto), run_js,
 * canvas.host_state (host state.json write, e.g. the agent's task list) and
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
  /** A slide click (canvas.submit) was accepted by the server (→ "✓ Sent" toast). `box`: sent from that sub-agent box. */
  onSubmitted?: (box?: string) => void;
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
      // Only the CURRENT main iframe talks to this page: box pages are
      // relayed (tagged with `box`) by the main runtime, so a message from
      // any other window — a box posting to window.top directly, another
      // frame, an extension — is ignored.
      const frame = mainCanvasFrame();
      const data = e.data;
      if (!frame || e.source !== frame.contentWindow || !data || typeof data !== "object") return;
      const box = typeof data.box === "string" && data.box ? (data.box as string) : undefined;
      const live = !isLiveRef.current || isLiveRef.current();

      switch (data.type) {
        case "canvas.ready":
          channel.markReady();
          return;

        case "canvas.run_js_result": {
          // run_js reply (main page, or a box relayed by the main runtime).
          const resolve = runJsPending.current.get(String(data.id));
          if (resolve) {
            runJsPending.current.delete(String(data.id));
            resolve(data.result as RunJsResult);
          }
          return;
        }

        case "canvas.state_patch": {
          // canvas.setState in the main page (or a box) → save it. One POST
          // at a time, in order.
          if (!live) return;
          const body = JSON.stringify({ sessionId, pageId: pageId(), ...(box ? { box } : {}), patch: data.patch });
          statePosts.current = statePosts.current.then(async () => {
            const state = await postCanvasState(body);
            // A later remount of the main canvas starts from the saved state.
            if (state && !box) onMainStateSavedRef.current?.(state);
          });
          return;
        }

        case "canvas.register_screen":
          if (typeof data.html === "string") screenStore.register(String(data.screenId), data.html);
          return;

        case "canvas.goto": {
          const html = screenStore.get(String(data.screenId));
          if (html) postToCanvas({ type: "restore_screen", html });
          return;
        }

        case "canvas.boxes_request":
          // Portal boxes: the main iframe (re)mounted and asks which boxes are live.
          postToCanvas({ type: "box.state", boxes: getBoxesRef.current?.() ?? [] });
          return;

        case "canvas.viewport": {
          // Viewport awareness: the agent learns the actual screen it renders
          // into. Box viewports carry `box` (+ `hidden` when the box is
          // display:none — its size may be 0).
          if (!live) return;
          const width = Number(data.width);
          const height = Number(data.height);
          const hidden = box ? data.hidden === true : false;
          const sized = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
          if (!sized && !hidden) return;
          fetch("/api/canvas/viewport", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId,
              width: sized ? width : 0,
              height: sized ? height : 0,
              ...(box ? { box, hidden } : {}),
            }),
          }).catch(() => {});
          return;
        }

        case "canvas.shell_stop": {
          // ■ Stop in a terminal box (main canvas): the same stop as the
          // Activity panel's Background strip.
          if (!live || box || typeof data.taskId !== "string" || !data.taskId) return;
          fetch(`/api/sessions/${encodeURIComponent(sessionId)}/background-tasks/stop`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ taskId: data.taskId, pageId: pageId() }),
          }).catch((err) => console.error("Failed to stop the shell:", err));
          return;
        }

        case "canvas.shortcut":
          // Ctrl+B / Ctrl+Alt+B typed inside the canvas (or a box): replay
          // it on this window, where the panels' shortcut handlers listen.
          window.dispatchEvent(canvasShortcutEvent(data));
          return;

        case "canvas.sent_move":
          // The page resized: the sent text boxes moved, their bubbles follow.
          moveSentBubbles(parseSentMoves(data.sent), box);
          return;

        case "canvas.submit":
          break;

        default:
          return;
      }

      // canvas.submit: the page shows the pending text until the agent
      // answers; a submit the server did not take must unlock it again.
      const unlock = () => postToCanvas(pendingClearMessage(box));
      if (!live) {
        unlock();
        return;
      }
      // The typed texts it sent float above their boxes — drawn here, the
      // iframe reloads on the agent's next save.
      showSentBubbles(parseSentTexts(data.sent), frame, box);
      const payload: Record<string, unknown> =
        typeof data.payload === "object" && data.payload !== null
          ? { ...data.payload }
          : { action: String(data.payload || "submit") };
      payload.sessionId = sessionId;
      // Relayed from a sub-agent box → routes to that box agent (decision #7).
      if (box) payload.box = box;
      payload.pageId = pageId();
      // The button's pending text: a page opened mid-turn shows the same lock.
      if (typeof data.pending === "string") payload.pendingText = data.pending;
      try {
        const res = await fetch("/api/canvas/submit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (res.ok) onSubmittedRef.current?.(box);
        else unlock();
      } catch (err) {
        console.error("Failed to post canvas submit:", err);
        unlock();
      }
    };

    window.addEventListener("message", handleCanvasMessage);
    return () => {
      window.removeEventListener("message", handleCanvasMessage);
    };
  }, [sessionId, postToCanvas, channel]);

  return { postToCanvas, channel, runJs };
}

/**
 * The keydown an app shortcut typed in the canvas stands for (canvas.shortcut
 * from runtime.js): always B, only the modifier flags come from the message.
 */
export function canvasShortcutEvent(data: { ctrlKey?: unknown; metaKey?: unknown; altKey?: unknown }): KeyboardEvent {
  return new KeyboardEvent("keydown", {
    key: "b",
    code: "KeyB",
    ctrlKey: data.ctrlKey === true,
    metaKey: data.metaKey === true,
    altKey: data.altKey === true,
    bubbles: true,
    cancelable: true,
  });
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

/**
 * A host state write (SSE canvas.host_state: the agent's task list) for the
 * canvas runtime: applied like canvas.setState, never posted back. A box's
 * is relayed by the main runtime to that box's frame.
 */
export function hostStateMessage(
  patch: Record<string, unknown>,
  box?: string
): { type: "canvas.host_state"; patch: Record<string, unknown>; box?: string } {
  return box ? { type: "canvas.host_state", patch, box } : { type: "canvas.host_state", patch };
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