/**
 * Session page state: meta + activities + pending approvals.
 *
 * Previously 6 scattered useState hooks inside the 1153-line page. All pure
 * transitions from the SSE handlers live here:
 *   - bootstrap → replace meta + activities + approvals (the server's open cards)
 *   - status    → meta merge (status/actionText/model/permissionMode)
 *   - activity  → merge-upsert by activityId (order preserved). The server
 *                 re-emits the FULL card state under one id per message /
 *                 tool call (sdk-event-map), so streaming updates one card.
 *   - permission.request → add (idempotent by requestId)
 *   - permission.resolved → remove
 *   - session.background_tasks → replace the Background strip's list
 * Envelopes are deduped by eventId (Set capped at ~512 — replayed SSE
 * events after a reconnect are dropped). The tree lives in the existing
 * treeReducer, which is idempotent by eventId on its own.
 */

import type {
  ActivityPayload,
  BackgroundTaskPayload,
  PermissionRequestPayload,
  SessionBootstrapPayload,
  SessionStatusPayload,
} from "@/protocol";
import type { EffortLevel } from "@/lib/models";

export interface SessionMeta {
  nativeSessionId: string;
  workspacePath: string;
  model?: string;
  /** SDK effort level; undefined = the model's default. */
  effort?: EffortLevel;
  permissionMode?: string;
  status?: string;
  actionMessage?: string;
  /** Server start of the main agent's working period (ISO); see selectWorkingSince. */
  startedAt?: string;
}

export interface SessionState {
  meta: SessionMeta;
  activities: ActivityPayload[];
  approvals: PermissionRequestPayload[];
  /** The main agent's running background tasks (Background strip; replaced as a whole). */
  backgroundTasks: BackgroundTaskPayload[];
  /** Event ids already applied — SSE replay guard, capped at ~512. */
  seenEventIds: Set<string>;
}

export type SessionAction =
  | { type: "bootstrap"; eventId: string; payload: SessionBootstrapPayload }
  | { type: "status"; eventId: string; payload: SessionStatusPayload }
  | { type: "activity"; eventId: string; payload: ActivityPayload }
  | { type: "permission_request"; eventId: string; payload: PermissionRequestPayload }
  | { type: "permission_resolved"; eventId: string; requestId: string }
  | { type: "background_tasks"; eventId: string; tasks: BackgroundTaskPayload[] }
  /** Optimistic local patch (interrupt button, model dropdown). */
  | { type: "meta_patch"; patch: Partial<SessionMeta> };

const SEEN_EVENT_IDS_CAP = 512;
/** Client-side activity cap (oldest cards drop first). */
export const ACTIVITY_CAP = 500;

export function initialSessionState(urlSessionId: string): SessionState {
  return {
    meta: {
      nativeSessionId: `native-${urlSessionId}`,
      workspacePath: "...",
    },
    activities: [],
    approvals: [],
    backgroundTasks: [],
    seenEventIds: new Set<string>(),
  };
}

/** Dedupe by eventId, keeping the cap at ~512 insertion-ordered ids. */
function dedupe(state: SessionState, eventId: string): SessionState | null {
  if (!eventId || state.seenEventIds.has(eventId)) {
    return null; // already applied → caller returns state unchanged
  }
  const next = new Set(state.seenEventIds);
  next.add(eventId);
  while (next.size > SEEN_EVENT_IDS_CAP) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return { ...state, seenEventIds: next };
}

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case "bootstrap": {
      const deduped = dedupe(state, action.eventId);
      if (!deduped) return state;
      const p = action.payload;
      return {
        ...deduped,
        meta: {
          nativeSessionId: p.nativeSessionId,
          workspacePath: p.workspacePath,
          model: p.model,
          effort: p.effort as EffortLevel | undefined,
          permissionMode: p.permissionMode,
          status: p.status.nativeStatus,
          actionMessage: p.status.message || undefined,
          startedAt: p.status.startedAt,
        },
        activities: p.recentActivity || [],
        // The server's open cards ARE the truth: a reload gets them back,
        // a resync drops the ones resolved while we were away.
        approvals: p.approvals,
        backgroundTasks: p.backgroundTasks ?? [],
      };
    }

    case "background_tasks": {
      const deduped = dedupe(state, action.eventId);
      if (!deduped) return state;
      return { ...deduped, backgroundTasks: action.tasks };
    }

    case "status": {
      const deduped = dedupe(state, action.eventId);
      if (!deduped) return state;
      const p = action.payload;
      return {
        ...deduped,
        meta: {
          ...deduped.meta,
          status: p.nativeStatus,
          actionMessage:
            p.nativeStatus === "running"
              ? p.message || deduped.meta.actionMessage || "Thinking..."
              : p.nativeStatus === "ready" || p.nativeStatus === "completed"
              ? undefined
              : p.message,
          model: p.model || deduped.meta.model,
          // Every status carries the mode shown now; none = not known yet
          // (e.g. "Claude Code's default" just chosen) → the button says Permissions.
          permissionMode: p.permissionMode || undefined,
          startedAt: p.startedAt,
        },
      };
    }

    case "activity": {
      const deduped = dedupe(state, action.eventId);
      if (!deduped) return state;
      const incoming = action.payload;
      if (incoming?.activityId) {
        const idx = deduped.activities.findIndex((a) => a.activityId === incoming.activityId);
        if (idx !== -1) {
          const next = [...deduped.activities];
          next[idx] = { ...next[idx], ...incoming };
          return { ...deduped, activities: next };
        }
      }
      const appended = [...deduped.activities, incoming];
      return { ...deduped, activities: appended.length > ACTIVITY_CAP ? appended.slice(-ACTIVITY_CAP) : appended };
    }

    case "permission_request": {
      const deduped = dedupe(state, action.eventId);
      if (!deduped) return state;
      if (deduped.approvals.some((p) => p.requestId === action.payload.requestId)) {
        return deduped;
      }
      return { ...deduped, approvals: [...deduped.approvals, action.payload] };
    }

    case "permission_resolved": {
      const deduped = dedupe(state, action.eventId);
      if (!deduped) return state;
      return {
        ...deduped,
        approvals: deduped.approvals.filter((p) => p.requestId !== action.requestId),
      };
    }

    case "meta_patch":
      return { ...state, meta: { ...state.meta, ...action.patch } };

    default:
      return state;
  }
}