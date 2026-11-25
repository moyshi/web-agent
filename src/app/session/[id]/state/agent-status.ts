/**
 * Main-agent status view model (D6/D7) — pure functions, no React.
 *
 *  - headerStatus: the header pill (Idle / Working / Stopped / Error),
 *    mapped from the main session's native status.
 *    `background_work` is Idle: the main turn ended, only box agents run
 *    (box activity never drives main status UI, D4).
 *  - floatingPill: the pill over the canvas. Visible while the main agent
 *    is working, or — amber — while any
 *    permission request (main or box) is pending.
 *  - currentStep: "Running <tool>…" for the main agent's in-flight tool in
 *    the current turn, else "Thinking…".
 */

import type { ActivityPayload } from "@/protocol";
import { classifyStatus, isWorking, type StatusClass } from "@/protocol/session-status";

export type HeaderStatusTone = StatusClass;

export interface HeaderStatus {
  tone: HeaderStatusTone;
  label: string;
}

const HEADER_LABELS: Record<HeaderStatusTone, string> = {
  idle: "Idle",
  working: "Working",
  stopped: "Stopped",
  error: "Error",
};

/** The header tone IS the shared status class (protocol/session-status). */
export function headerStatus(status: string | undefined): HeaderStatus {
  const tone: HeaderStatusTone = classifyStatus(status);
  return { tone, label: HEADER_LABELS[tone] };
}

/**
 * Start of the floating pill's elapsed timer (D7). The server's start of
 * the main working period wins (survives a reload mid-turn); the page's
 * own timestamp is only a fallback for events without one (older server).
 * Not working → null.
 */
export function selectWorkingSince(input: {
  working: boolean;
  serverStartedAt: string | undefined;
  localSince: number | null;
}): number | null {
  if (!input.working) return null;
  if (input.serverStartedAt) {
    const t = Date.parse(input.serverStartedAt);
    if (Number.isFinite(t)) return t;
  }
  return input.localSince;
}

/** m:ss (h:mm:ss past an hour). Negative / non-finite → 0:00. */
export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * The main agent's current step. Walks main activities newest-first and
 * returns the first running tool; stops at a turn boundary (a "session"
 * card — turn result / interrupt — or an "error" card) so a tool left
 * "running" by an earlier turn never shows.
 */
export function currentStep(activities: ActivityPayload[]): string {
  for (let i = activities.length - 1; i >= 0; i--) {
    const a = activities[i];
    if (a.box) continue;
    if (a.kind === "session" || a.kind === "error") break;
    if (a.kind === "tool" && a.status === "running") {
      const name = a.title.replace(/^Tool:\s*/, "").trim() || "tool";
      return `Running ${name}…`;
    }
  }
  return "Thinking…";
}

export type FloatingPillState =
  | { tone: "approval"; label: string }
  | { tone: "working"; label: string; step: string };

export function floatingPill(input: {
  status: string | undefined;
  pendingApprovals: number;
  activities: ActivityPayload[];
}): FloatingPillState | null {
  if (input.pendingApprovals > 0) return { tone: "approval", label: "Needs your approval" };
  if (isWorking(input.status)) {
    return { tone: "working", label: "Agent is working", step: currentStep(input.activities) };
  }
  return null;
}
