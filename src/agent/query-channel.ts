/**
 * Agent Layer: the lifecycle of ONE main-agent SDK query ("channel") — pure.
 *
 *   turn ──result, steers pending──▶ held ──last steer answered / grace──┐
 *    ▲ │                              │ (a steer "started" a new turn)    │
 *    │ │◀─────────────────────────────┘                                  │
 *    │ └──result──┬──background tasks running───▶ background ─┐          │
 *    │            └──none───────────────────────▶ draining ◀──┼──────────┘
 *    │                                                (query  │
 *    └──── user turn / sub-agent report turn ─────────────────┘  finishing)
 *
 *   draining ──stream end──▶ closed(finished)
 *   turn ──■ with background tasks──▶ turn(interrupting) ──result──▶ background | draining
 *          (query.interrupt(): the CLI ends the turn, background tasks keep running)
 *   any ──⏸ / ⛔──▶ closed(interrupted | closed) · stream error ──▶ closed(error)
 *
 * Background tasks = every running backgrounded task of the query: sub-agents,
 * shells started with run_in_background, monitors, workflows … A CLI with a
 * running background shell never finishes its query, so draining would wait
 * for it forever: while any runs, the channel stays in `background`.
 *
 * `transition(state, event, ctx)` returns the next state and the EFFECTS the
 * runner must execute (status writes, waiter release, input end, grace
 * timer, abort). It owns every main-status write a query makes — the
 * mapper's result status is ignored for the main agent — so the final
 * status always follows the outcome (a failed turn never ends as `ready`).
 * A closed channel ignores every later event.
 */

/**
 * Fallback only: a CLI that never emits `command_lifecycle` for a steer
 * (older CLIs) cannot tell us whether it was answered. A held turn drops
 * such a steer this long after it was pushed, so the status never sticks
 * on Working. The bundled CLI acknowledges a steer ("queued") within ms.
 */
export const STEER_ACK_GRACE_MS = 3000;

/**
 * After the last background task settles, how long the query waits for the
 * CLI to wake the main agent with its report before the input is ended.
 */
export const REPORT_GRACE_MS = 5000;

/** The last `command_lifecycle` state the CLI reported for a steer ("pushed" = none yet). */
export type SteerProgress = "pushed" | "queued" | "started";

export interface PendingSteer {
  progress: SteerProgress;
  pushedAt: number;
}

/** Steers (D5) not yet answered, by the uuid stamped on the pushed message. */
export type Steers = ReadonlyMap<string, PendingSteer>;

/** How a turn ended: "interrupted" = ■ stopped it in place (query.interrupt()). */
export type TurnOutcome = "completed" | "failed" | "interrupted";

export type ChannelPhase =
  /**
   * A main turn is in flight; steers are accepted. `interrupting`: ■ asked
   * the CLI to end it (query.interrupt()); its result ends it as interrupted.
   */
  | { kind: "turn"; steers: Steers; interrupting?: boolean }
  /** A result arrived while steers were pending: the turn is held open. */
  | { kind: "held"; steers: Steers; outcome: TurnOutcome }
  /** Turn over; the query stays alive only for background tasks. */
  | { kind: "background"; outcome: TurnOutcome }
  /** Input ended; the query is finishing (`cliTurn`: the CLI runs one more turn on its own). */
  | { kind: "draining"; outcome: TurnOutcome; cliTurn: boolean }
  | { kind: "closed"; reason: "finished" | "interrupted" | "closed" | "error" };

export interface ChannelState {
  phase: ChannelPhase;
  /** The CLI has emitted at least one `command_lifecycle` on this channel. */
  lifecycleSeen: boolean;
}

export type ChannelEvent =
  /** A new user message was pushed into the live input (not a steer). */
  | { type: "userTurn" }
  | { type: "steer"; uuid: string }
  | { type: "lifecycle"; uuid?: string; state?: string }
  /** system/init — the CLI starts a turn. */
  | { type: "init" }
  /** Top-level assistant output (assistant / stream_event, no parent tool use). */
  | { type: "agentOutput" }
  | { type: "result"; isError: boolean }
  | { type: "taskNotification" }
  | { type: "graceExpired" }
  /**
   * ■ on a turn while background tasks run: the runner calls
   * query.interrupt() (perTaskStopAffordance spares the tasks); the CLI
   * ends the turn with a result.
   */
  | { type: "interruptTurn" }
  /** ⏸ interrupt / ⛔ close by the user. */
  | { type: "abort"; reason: "interrupted" | "closed" }
  /** The query's message stream finished normally. */
  | { type: "streamEnd" }
  | { type: "streamThrew"; message: string; aborted: boolean };

export type ChannelStatus = "running" | "completed" | "failed" | "background_work" | "ready" | "interrupted";

export type ChannelEffect =
  | { type: "setStatus"; status: ChannelStatus; message?: string }
  /** Resolve the submit() promises waiting on this channel's turn. */
  | { type: "releaseWaiters" }
  | { type: "endInput" }
  | { type: "armGrace"; delayMs: number }
  | { type: "clearGrace" }
  /** Abort + close the SDK query. */
  | { type: "abortQuery" }
  /** Emit a visible error activity. */
  | { type: "reportError"; message: string };

export interface ChannelContext {
  now: number;
  /** Background tasks are still running in this query (after observing the event's message). */
  backgroundWork: boolean;
}

export interface Transition {
  state: ChannelState;
  effects: ChannelEffect[];
}

export const WORKING = "Working…";
export const REVIEWING = "Reviewing sub-agent report…";
export const INTERRUPTED = "Execution interrupted by user";
export const FAILED = "Agent turn failed";
export const ENDED_MID_TURN = "The agent's query ended before the turn finished.";
/** Status message while the query stays open only for background tasks. */
export const BACKGROUND = "Background tasks running";

/** A fresh channel: its first user message is the turn. */
export function openChannel(): Transition {
  return {
    state: { phase: { kind: "turn", steers: new Map() }, lifecycleSeen: false },
    effects: [{ type: "setStatus", status: "running", message: WORKING }],
  };
}

/** A main turn is in flight — a user message steers it (D5). */
export function isTurnActive(state: ChannelState): boolean {
  return state.phase.kind === "turn" || state.phase.kind === "held";
}

/** The live input still takes a new user turn. */
export function acceptsTurn(state: ChannelState): boolean {
  return isTurnActive(state) || state.phase.kind === "background";
}

export function isClosed(state: ChannelState): boolean {
  return state.phase.kind === "closed";
}

const status = (s: ChannelStatus, message?: string): ChannelEffect =>
  message === undefined ? { type: "setStatus", status: s } : { type: "setStatus", status: s, message };

function outcomeStatus(outcome: TurnOutcome): ChannelEffect {
  if (outcome === "interrupted") return status("interrupted", INTERRUPTED);
  return outcome === "failed" ? status("failed", FAILED) : status("completed");
}

/** Grace timer for a held phase: armed for the oldest unacknowledged steer, else cleared. */
function graceFor(steers: Steers, now: number): ChannelEffect {
  const pushed = [...steers.values()].filter((s) => s.progress === "pushed");
  if (pushed.length === 0) return { type: "clearGrace" };
  const oldest = Math.min(...pushed.map((s) => s.pushedAt));
  return { type: "armGrace", delayMs: Math.max(0, oldest + STEER_ACK_GRACE_MS - now) };
}

/** The main turn is over (no steer left to answer). */
function endTurn(state: ChannelState, outcome: TurnOutcome, ctx: ChannelContext): Transition {
  const effects: ChannelEffect[] = [{ type: "clearGrace" }, outcomeStatus(outcome)];
  if (ctx.backgroundWork) {
    // Background tasks keep the query alive; their completion wakes the
    // main agent, and a new user message starts a turn right away. A
    // failed / interrupted turn stays visibly so.
    if (outcome === "completed") effects.push(status("background_work", BACKGROUND));
    effects.push({ type: "releaseWaiters" });
    return { state: { ...state, phase: { kind: "background", outcome } }, effects };
  }
  // The turn is over: its waiters go now, not when the query finishes — a
  // message queued behind it must reach runTurn, which waits for the
  // finishing query visibly (never a silent hang on the submit queue).
  effects.push({ type: "endInput" }, { type: "releaseWaiters" });
  return { state: { ...state, phase: { kind: "draining", outcome, cliTurn: false } }, effects };
}

function close(state: ChannelState, reason: "finished" | "interrupted" | "closed" | "error", effects: ChannelEffect[]): Transition {
  return { state: { ...state, phase: { kind: "closed", reason } }, effects };
}

const same = (state: ChannelState): Transition => ({ state, effects: [] });

export function transition(state: ChannelState, event: ChannelEvent, ctx: ChannelContext): Transition {
  const phase = state.phase;
  if (phase.kind === "closed") return same(state); // a closed channel drops every later event

  switch (event.type) {
    case "userTurn": {
      if (phase.kind === "background") {
        return {
          state: { ...state, phase: { kind: "turn", steers: new Map() } },
          effects: [{ type: "clearGrace" }, status("running", WORKING)],
        };
      }
      // turn / held: the CLI queues it behind the running turn. draining:
      // the input has ended — the runner never pushes there.
      return same(state);
    }

    case "steer": {
      if (phase.kind !== "turn" && phase.kind !== "held") return same(state);
      const steers = new Map(phase.steers).set(event.uuid, { progress: "pushed", pushedAt: ctx.now });
      if (phase.kind === "turn") return { state: { ...state, phase: { ...phase, steers } }, effects: [] };
      return { state: { ...state, phase: { ...phase, steers } }, effects: [graceFor(steers, ctx.now)] };
    }

    case "lifecycle": {
      // The CLI's receipt for a uuid-stamped input message (live-tested
      // SDK 0.3.317): queued → started → completed | cancelled. A steer
      // folded into the turn completes BEFORE its result; one that missed
      // the last tool boundary starts a second turn AFTER it.
      const seen: ChannelState = { ...state, lifecycleSeen: true };
      if (phase.kind !== "turn" && phase.kind !== "held") return same(seen);
      const steer = event.uuid ? phase.steers.get(event.uuid) : undefined;
      if (!steer || !event.uuid) return same(seen);
      const steers = new Map(phase.steers);
      if (event.state === "queued" || event.state === "started") {
        steers.set(event.uuid, { ...steer, progress: event.state });
      } else if (event.state === "completed" || event.state === "cancelled") {
        steers.delete(event.uuid);
      } else {
        return same(seen);
      }
      if (phase.kind === "turn") return { state: { ...seen, phase: { ...phase, steers } }, effects: [] };
      // held
      if (event.state === "started") {
        // A new turn answers it; its result ends ours.
        return { state: { ...seen, phase: { kind: "turn", steers } }, effects: [{ type: "clearGrace" }] };
      }
      if (steers.size === 0) return endTurn(seen, phase.outcome, ctx);
      return { state: { ...seen, phase: { ...phase, steers } }, effects: [graceFor(steers, ctx.now)] };
    }

    case "init":
    case "agentOutput": {
      if (phase.kind === "held") {
        if (event.type !== "init" || state.lifecycleSeen) return same(state);
        // A CLI without lifecycle receipts started a new turn after our
        // held result: it answers the unacknowledged steers.
        const steers = new Map([...phase.steers].filter(([, s]) => s.progress !== "pushed"));
        return { state: { ...state, phase: { kind: "turn", steers } }, effects: [{ type: "clearGrace" }] };
      }
      if (phase.kind === "background") {
        // The CLI woke the main agent on its own (a background task's report).
        return {
          state: { ...state, phase: { kind: "turn", steers: new Map() } },
          effects: [{ type: "clearGrace" }, status("running", REVIEWING)],
        };
      }
      if (phase.kind === "draining" && !phase.cliTurn) {
        // Input ended, but the CLI runs one more turn (a queued report).
        return { state: { ...state, phase: { ...phase, cliTurn: true } }, effects: [status("running", WORKING)] };
      }
      return same(state);
    }

    case "result": {
      const outcome: TurnOutcome = event.isError ? "failed" : "completed";
      if (phase.kind === "turn") {
        // ■ asked the CLI to end this turn: its result is the interrupted end.
        if (phase.interrupting) return endTurn(state, "interrupted", ctx);
        if (phase.steers.size > 0) {
          // Steers still pending at a result → the turn is held open: the
          // status stays running (the result's status is not written).
          return {
            state: { ...state, phase: { kind: "held", steers: phase.steers, outcome } },
            effects: [graceFor(phase.steers, ctx.now)],
          };
        }
        return endTurn(state, outcome, ctx);
      }
      if (phase.kind === "held") {
        return { state: { ...state, phase: { ...phase, outcome } }, effects: [graceFor(phase.steers, ctx.now)] };
      }
      if (phase.kind === "background") return endTurn(state, outcome, ctx);
      // draining: the CLI's own extra turn finished.
      return {
        state: { ...state, phase: { kind: "draining", outcome, cliTurn: false } },
        effects: [outcomeStatus(outcome)],
      };
    }

    case "taskNotification": {
      if (phase.kind === "background" && !ctx.backgroundWork) {
        // Last background task settled. The CLI may wake the main agent
        // with its report (its output moves us to a turn), or not at all
        // (live-tested: a shell stopped through stop_task wakes nothing).
        // So: idle now, and end the input if no turn starts in a moment.
        const effects: ChannelEffect[] = [{ type: "armGrace", delayMs: REPORT_GRACE_MS }];
        if (phase.outcome === "completed") effects.unshift(status("completed"));
        return { state, effects };
      }
      return same(state);
    }

    case "graceExpired": {
      if (phase.kind === "background" && !ctx.backgroundWork) {
        // No report turn came: the query has nothing left to do.
        return {
          state: { ...state, phase: { kind: "draining", outcome: phase.outcome, cliTurn: false } },
          effects: [{ type: "endInput" }],
        };
      }
      if (phase.kind !== "held") return same(state);
      const steers = new Map(
        [...phase.steers].filter(([, s]) => !(s.progress === "pushed" && ctx.now - s.pushedAt >= STEER_ACK_GRACE_MS))
      );
      if (steers.size === 0) return endTurn(state, phase.outcome, ctx);
      return { state: { ...state, phase: { ...phase, steers } }, effects: [graceFor(steers, ctx.now)] };
    }

    case "interruptTurn": {
      if (phase.kind !== "turn" && phase.kind !== "held") return same(state);
      // The status is written by the caller (interrupted). Pending steers
      // are no longer tracked: the CLI answers them in a turn of its own,
      // which the background phase sees as the agent's own output.
      return {
        state: { ...state, phase: { kind: "turn", steers: new Map(), interrupting: true } },
        effects: [{ type: "clearGrace" }],
      };
    }

    case "abort":
      // The status is written by the caller (⏸ writes `interrupted`, ⛔
      // lets the engine write its own message).
      return close(state, event.reason, [
        { type: "clearGrace" },
        { type: "endInput" },
        { type: "abortQuery" },
        { type: "releaseWaiters" },
      ]);

    case "streamEnd": {
      const effects: ChannelEffect[] = [{ type: "clearGrace" }];
      if (phase.kind === "draining" || phase.kind === "background") {
        if (phase.outcome === "completed") effects.push(status("ready"));
        effects.push({ type: "endInput" }, { type: "releaseWaiters" });
        return close(state, "finished", effects);
      }
      if (phase.kind === "turn" && phase.interrupting) {
        // ■ ended the turn and the query finished with it: not an error.
        effects.push(status("interrupted", INTERRUPTED), { type: "endInput" }, { type: "releaseWaiters" });
        return close(state, "interrupted", effects);
      }
      // turn / held: the query stopped without the turn's result.
      effects.push(
        { type: "reportError", message: ENDED_MID_TURN },
        status("failed", ENDED_MID_TURN),
        { type: "endInput" },
        { type: "releaseWaiters" }
      );
      return close(state, "error", effects);
    }

    case "streamThrew": {
      if (event.aborted) {
        return close(state, "interrupted", [
          { type: "clearGrace" },
          status("interrupted", INTERRUPTED),
          { type: "endInput" },
          { type: "releaseWaiters" },
        ]);
      }
      return close(state, "error", [
        { type: "clearGrace" },
        { type: "reportError", message: event.message },
        status("failed", event.message),
        { type: "endInput" },
        { type: "releaseWaiters" },
      ]);
    }
  }
}
