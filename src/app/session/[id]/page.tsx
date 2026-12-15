"use client";

import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { treeReducer, initialTreeState, shownTree } from "@/renderer/tree-reducer";
import type { BoxStatePayload, ServerEvent } from "@/protocol";
import { initialSessionState, sessionReducer } from "./state/session-reducer";
import { useSessionEvents } from "./hooks/use-session-events";
import { hostStateMessage, pendingClearMessage, pendingShowMessage, useCanvasBridge } from "./hooks/use-canvas-bridge";
import { PageElsewhere } from "./components/page-elsewhere";
import { useSessionActions } from "./hooks/use-session-actions";
import { SessionHeader } from "./components/session-header";
import { CanvasTopStack, FloatingPill, SentToast } from "./components/floating-pill";
import { floatingPill, headerStatus, selectWorkingSince } from "./state/agent-status";
import { isWorking } from "@/protocol/session-status";
import { CanvasFrame } from "./components/canvas-frame";
import { ApprovalCards } from "./components/approval-cards";
import { PermissionDrawer } from "./components/permission-drawer";
import { ContextDrawer } from "./components/context-drawer";
import type { ModelPick } from "@/components/ModelPicker";
import { ActivityPanel } from "./components/activity-panel";
import { useActivityPanel } from "./hooks/use-activity-panel";
import { SessionSidebar, useSessionSidebar } from "@/components/SessionSidebar";
import { AuthGate } from "./components/auth-gate";
import { FirstRunTour } from "./components/first-run-tour";
import { useFirstRunTour } from "./hooks/use-first-run-tour";
import { REPORT_PROBLEM_PROMPT } from "@/lib/first-run-tour";

/**
 * Session workspace page — composition only (state/reducers/hooks/components
 * live in ./state, ./hooks, ./components). SSE events flow through
 * useSessionEvents → onEvent → session/tree reducers + canvas bridge;
 * iframe interactions flow back through useCanvasBridge → actions.
 */
export default function SessionWorkspacePage() {
  const params = useParams();
  const sessionId = Array.isArray(params.id) ? params.id[0] : (params.id as string);

  const [treeState, dispatchTree] = useReducer(treeReducer, initialTreeState);
  const [session, dispatchSession] = useReducer(sessionReducer, sessionId, initialSessionState);
  const [permDrawerOpen, setPermDrawerOpen] = useState(false);
  const [contextDrawerOpen, setContextDrawerOpen] = useState(false);

  const actions = useSessionActions(sessionId);

  useEffect(() => {
    if (typeof window !== "undefined" && sessionId) {
      (window as any).__sessionId = sessionId;
    }
  }, [sessionId]);

  // Portal boxes: name → latest box.state. A ref (replayed to the main
  // iframe whenever it remounts) + live state for the Activity panel.
  const boxesRef = useRef<Record<string, BoxStatePayload>>({});
  const [boxes, setBoxes] = useState<BoxStatePayload[]>([]);

  // Activity panel (D2): user clicks (toggle, floating pill) + auto open:
  // a send to the main agent opens it, the main turn's end closes it again.
  const activityPanel = useActivityPanel(sessionId);
  const { mainSent, mainIdle } = activityPanel;
  // Sessions sidebar (left): open/width prefs + Ctrl+B, shared with the header toggle.
  const sidebar = useSessionSidebar();
  // First-run tour: once per install after the login check; Help menu replays it.
  const tour = useFirstRunTour();
  /** Help menu → "Report a problem or idea" could not be sent. */
  const [reportError, setReportError] = useState<string | null>(null);

  // "✓ Sent" toast (D9): bumped after an accepted slide click or message.
  // Sends to the main agent (no box) also auto-open the Activity panel.
  const [sentSignal, setSentSignal] = useState(0);
  const markSent = useCallback(
    (box?: string) => {
      setSentSignal((n) => n + 1);
      if (!box) mainSent();
    },
    [mainSent]
  );

  // One live page per session: set while another page has it (the stream is closed).
  const awayRef = useRef(false);

  // Canvas bridge first (the page needs postToCanvas). The iframe has no
  // interrupt path — Stop / Stop all live in the Activity panel only.
  const { postToCanvas, channel, runJs } = useCanvasBridge({
    sessionId,
    onSubmitted: markSent,
    getBoxes: () => Object.values(boxesRef.current),
    // A later remount of the main canvas starts from the saved state.
    onMainStateSaved: (state) => dispatchTree({ type: "APPLY_STATE", state }),
    isLive: () => !awayRef.current,
  });

  const applyBoxes = useCallback(
    (updates: BoxStatePayload[], replace = false) => {
      const next = replace ? {} : { ...boxesRef.current };
      for (const b of updates) next[b.box] = b;
      boxesRef.current = next;
      setBoxes(Object.values(next));
      postToCanvas({ type: "box.state", boxes: Object.values(next) });
    },
    [postToCanvas]
  );

  const handleInterrupt = useCallback(async () => {
    dispatchSession({ type: "meta_patch", patch: { status: "interrupted", actionMessage: "Interrupted" } });
    await actions.interrupt();
  }, [actions]);

  const handleInterruptAll = useCallback(async () => {
    dispatchSession({ type: "meta_patch", patch: { status: "interrupted", actionMessage: "All agents stopped" } });
    await actions.interruptAll();
  }, [actions]);

  const onEvent = useCallback(
    (envelope: ServerEvent) => {
      switch (envelope.type) {
        case "session.bootstrap": {
          const p = envelope.payload;
          dispatchSession({ type: "bootstrap", eventId: envelope.eventId, payload: p });
          dispatchTree({
            type: "APPLY_SNAPSHOT",
            eventId: envelope.eventId,
            payload: { tree: p.tree, reason: "bootstrap" },
          });
          // `pending` is bootstrap-only: kept out of the stored box list.
          applyBoxes((p.boxes ?? []).map(({ pending: _pending, ...b }) => b), true);
          // Submits still waiting for their agent (page opened mid-turn):
          // lock the canvas / box once the bootstrap's page is ready.
          const waiting = [
            ...(p.pendingSubmit !== undefined ? [pendingShowMessage(p.pendingSubmit)] : []),
            ...(p.boxes ?? []).flatMap((b) => (b.pending !== undefined ? [pendingShowMessage(b.pending, b.box)] : [])),
          ];
          if (waiting.length > 0) {
            channel
              .whenReady(p.tree.revision, 15_000)
              .then(() => waiting.forEach((m) => postToCanvas(m)))
              .catch(() => {});
          }
          break;
        }
        case "page.elsewhere":
          // Another page is live: show its last canvas, dimmed (PageElsewhere).
          dispatchTree({
            type: "APPLY_SNAPSHOT",
            eventId: envelope.eventId,
            payload: { tree: envelope.payload.tree, reason: "bootstrap" },
          });
          break;
        case "box.state":
          applyBoxes([envelope.payload]);
          break;
        case "tree.snapshot":
          dispatchTree({ type: "APPLY_SNAPSHOT", eventId: envelope.eventId, payload: envelope.payload });
          break;
        case "canvas.run_js":
          // Agent's run_js: runs in this page's canvas.
          void runJs(envelope.payload);
          break;
        case "canvas.host_state": {
          // Host state write (the agent's task list): applied live like
          // canvas.setState; a later main remount starts from `state`.
          const { box, patch, state } = envelope.payload;
          postToCanvas(hostStateMessage(patch, box));
          if (!box) dispatchTree({ type: "APPLY_STATE", state });
          break;
        }
        case "activity.append":
          // Activity/status live in the session reducer only — the canvas
          // iframe renders no activity UI (D1).
          dispatchSession({ type: "activity", eventId: envelope.eventId, payload: envelope.payload });
          break;
        case "session.status":
          dispatchSession({ type: "status", eventId: envelope.eventId, payload: envelope.payload });
          break;
        case "session.background_tasks":
          dispatchSession({ type: "background_tasks", eventId: envelope.eventId, tasks: envelope.payload.tasks });
          break;
        case "permission.request":
          dispatchSession({ type: "permission_request", eventId: envelope.eventId, payload: envelope.payload });
          break;
        case "permission.resolved":
          dispatchSession({
            type: "permission_resolved",
            eventId: envelope.eventId,
            requestId: envelope.payload.requestId,
          });
          break;
      }
    },
    [applyBoxes, runJs, postToCanvas, channel]
  );

  const { connectionStatus, away, moveHere } = useSessionEvents({ sessionId, onEvent });
  awayRef.current = away !== null;

  const handleModelChange = useCallback(
    async (pick: ModelPick) => {
      dispatchSession({ type: "meta_patch", patch: { model: pick.model, effort: pick.effort } });
      await actions.setModel(pick);
    },
    [actions]
  );

  const currentTree = shownTree(treeState);
  // tree.root IS the canvas node — no split/stack unwrap.
  const canvasNode = currentTree?.root ?? null;

  // Main-agent status only — box agents never drive these (D4).
  const isRunning = isWorking(session.meta.status);
  const status = headerStatus(session.meta.status, session.backgroundTasks.length);

  // Elapsed for the floating pill: the server's start of the main working
  // period (survives a reload mid-turn). The local timestamp is only the
  // fallback for status events that carry none (older server).
  const [localSince, setLocalSince] = useState<number | null>(null);
  useEffect(() => {
    setLocalSince(isRunning ? Date.now() : null);
  }, [isRunning]);

  // A main turn ended: unlock the canvas if a submit's pending text is still
  // shown (normally the agent's save already reloaded the page). Boxes clear
  // on their own save (every box turn after input must re-render).
  const wasRunning = useRef(isRunning);
  useEffect(() => {
    if (wasRunning.current && !isRunning) {
      postToCanvas(pendingClearMessage());
      mainIdle(); // auto-opened Activity panel closes again
    }
    wasRunning.current = isRunning;
  }, [isRunning, postToCanvas, mainIdle]);
  const workingSince = selectWorkingSince({
    working: isRunning,
    serverStartedAt: session.meta.startedAt,
    localSince,
  });

  const pill = useMemo(
    () =>
      floatingPill({
        status: session.meta.status,
        pendingApprovals: session.approvals.length,
        activities: session.activities,
      }),
    [session.meta.status, session.approvals.length, session.activities]
  );

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
      <SessionHeader
        sessionId={sessionId}
        meta={session.meta}
        connectionStatus={connectionStatus}
        status={status}
        sessionsOpen={sidebar.open}
        onToggleSessions={sidebar.toggle}
        activityOpen={activityPanel.open}
        onToggleActivity={activityPanel.togglePanel}
        onOpenWorkspace={() => void actions.openWorkspace()}
        onModelChange={(m) => void handleModelChange(m)}
        onNewSession={() => void actions.newSession()}
        onFork={() => void actions.fork()}
        onTogglePermissions={() => {
          setContextDrawerOpen(false);
          setPermDrawerOpen((open) => !open);
        }}
        onOpenContext={() => {
          setPermDrawerOpen(false);
          setContextDrawerOpen(true);
        }}
        onReplayTour={tour.replay}
        onAskHowItWorks={tour.ask}
        onReportProblem={() => {
          // A normal user message to the main agent (same path as the tour's Ask).
          setReportError(null);
          void actions.sendMessage(REPORT_PROBLEM_PROMPT).then((error) => {
            if (error) setReportError(error);
            else markSent();
          });
        }}
      />

      {/* Sessions | canvas | activity under the header: the panels shrink the canvas, never cover it; closed = gone. */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <SessionSidebar
          ui={sidebar}
          currentSessionId={sessionId}
          currentFolder={session.meta.workspacePath && session.meta.workspacePath !== "..." ? session.meta.workspacePath : undefined}
          currentWorking={isRunning}
        />
        <CanvasFrame
          canvasNode={canvasNode}
          treeRevision={currentTree?.revision ?? 0}
          sessionId={sessionId}
          channel={channel}
          overlays={
            <>
              {/* Floating pill (D7) with the approval cards right below it (D8). */}
              <CanvasTopStack>
                <FloatingPill pill={pill} workingSince={workingSince} onClick={activityPanel.openPanel} />
                <ApprovalCards
                  approvals={session.approvals}
                  onDecide={(approval, decision, denyReason) =>
                    void actions.decide(approval, decision, denyReason)
                  }
                />
              </CanvasTopStack>
              <SentToast signal={sentSignal} />
              <PermissionDrawer
                sessionId={sessionId}
                open={permDrawerOpen}
                onClose={() => setPermDrawerOpen(false)}
                loadPermissions={actions.loadPermissions}
                savePermissions={actions.savePermissions}
              />
              <ContextDrawer
                sessionId={sessionId}
                open={contextDrawerOpen}
                onClose={() => setContextDrawerOpen(false)}
                loadContextUsage={actions.loadContextUsage}
              />
            </>
          }
        />
        <ActivityPanel
          open={activityPanel.open}
          onToggle={activityPanel.togglePanel}
          width={activityPanel.width}
          onWidthChange={activityPanel.setWidth}
          autoOpen={activityPanel.autoOpen}
          onAutoOpenChange={activityPanel.setAutoOpen}
          prefsError={activityPanel.prefsError}
          onDismissPrefsError={activityPanel.clearPrefsError}
          activities={session.activities}
          boxes={boxes}
          mainWorking={isRunning}
          backgroundTasks={session.backgroundTasks}
          onStopMain={() => void handleInterrupt()}
          onStopBox={(box) => void actions.interruptBox(box)}
          onStopTask={(taskId) => void actions.stopBackgroundTask(taskId)}
          onStopAll={() => void handleInterruptAll()}
          sessionId={sessionId}
          onSend={async (text, box, attachments) => {
            const error = await actions.sendMessage(text, box, attachments);
            if (!error) markSent(box);
            return error;
          }}
        />
      </div>
      {/* One live page per session: "Move it here?" while another page has it. */}
      <PageElsewhere away={away} onMoveHere={moveHere} />
      {/* Login check: covers the session view only when refused or failed. */}
      <AuthGate sessionId={sessionId} onAllowed={tour.authAllowed} />
      <FirstRunTour
        open={tour.open}
        startStep={tour.startStep}
        openKey={tour.openKey}
        onClose={tour.close}
        onAsk={async (text) => {
          // Same path as the Activity panel's message box: a normal user message to the main agent.
          const error = await actions.sendMessage(text);
          if (!error) markSent();
          return error;
        }}
        error={tour.error ?? reportError}
        onDismissError={() => {
          tour.clearError();
          setReportError(null);
        }}
      />
    </div>
  );
}