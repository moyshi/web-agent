/**
 * Protocol: the MAIN agent's session-status machine — pure, shared by the
 * server (engine.setStatus, the only writer) and the client (header pill,
 * floating pill, sidebar dot).
 *
 *   ready ──▶ running ──▶ completed ──▶ ready
 *                             └──────▶ background_work ──▶ running / ready
 *
 *   any ──▶ interrupted · failed      (⏸ / ⛔ / errors)
 *   interrupted · failed ──▶ running · ready   (a new turn / query end)
 *
 * There is no "waiting for the user" status: the agent never blocks on
 * the user — the user's reply is its next message (a new turn or a steer).
 * Box agents never write a main status.
 */

export const NATIVE_SESSION_STATUSES = [
  "ready",
  "running",
  "background_work",
  "interrupted",
  "completed",
  "failed",
] as const;

export type NativeSessionStatus = (typeof NATIVE_SESSION_STATUSES)[number];

/** How every UI surface classifies a main status. */
export type StatusClass = "working" | "idle" | "stopped" | "error";

/** True while the MAIN agent is mid-turn. The one shared rule. */
export function isWorking(status: string | undefined): boolean {
  return status === "running";
}

export function classifyStatus(status: string | undefined): StatusClass {
  if (isWorking(status)) return "working";
  if (status === "interrupted") return "stopped";
  if (status === "failed") return "error";
  return "idle"; // ready · completed · background_work · unset
}

/** Allowed next statuses per status (identical consecutive statuses are duplicates, not transitions). */
const TRANSITIONS: Record<NativeSessionStatus, readonly NativeSessionStatus[]> = {
  ready: ["running", "interrupted", "failed"],
  running: ["background_work", "completed", "ready", "interrupted", "failed"],
  completed: ["ready", "background_work", "running", "interrupted", "failed"],
  background_work: ["running", "completed", "ready", "interrupted", "failed"],
  // A result arriving after an interrupt is stale → no completed/background.
  interrupted: ["running", "ready", "failed"],
  failed: ["running", "ready", "interrupted"],
};

export function canTransition(prev: NativeSessionStatus, next: NativeSessionStatus): boolean {
  return TRANSITIONS[prev].includes(next);
}

export type StatusDecision =
  | { kind: "apply" }
  | { kind: "duplicate" }
  | { kind: "rejected"; reason: string };

/** What setStatus does with `next` given the current status. */
export function applyStatus(prev: NativeSessionStatus, next: NativeSessionStatus): StatusDecision {
  if (prev === next) return { kind: "duplicate" };
  if (!canTransition(prev, next)) {
    return { kind: "rejected", reason: `illegal main-status transition ${prev} → ${next}` };
  }
  return { kind: "apply" };
}
