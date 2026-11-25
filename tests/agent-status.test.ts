/**
 * Tests: header status pill (D6), floating pill visibility/text (D7, D4),
 * current-step text and elapsed formatting.
 */

import { describe, it, expect } from "vitest";
import type { ActivityPayload } from "@/protocol";
import {
  currentStep,
  floatingPill,
  formatElapsed,
  headerStatus,
} from "@/app/session/[id]/state/agent-status";
import { isWorking } from "@/protocol/session-status";

let seq = 0;
function act(partial: Partial<ActivityPayload>): ActivityPayload {
  return {
    activityId: `a${++seq}`,
    timestamp: "2026-11-15T00:00:00.000Z",
    kind: "event",
    title: "x",
    ...partial,
  };
}

const tool = (name: string, status: ActivityPayload["status"], box?: string) =>
  act({ kind: "tool", title: `Tool: ${name}`, status, ...(box ? { box } : {}) });

describe("headerStatus (D6)", () => {
  it.each([
    ["running", "Working"],
    ["interrupted", "Stopped"],
    ["failed", "Error"],
    ["ready", "Idle"],
    ["completed", "Idle"],
    ["background_work", "Idle"],
    [undefined, "Idle"],
  ])("%s → %s", (status, label) => {
    expect(headerStatus(status as string | undefined).label).toBe(label);
  });

  it("only running counts as working (shared isWorking)", () => {
    expect(isWorking("running")).toBe(true);
    expect(isWorking("background_work")).toBe(false);
  });
});

describe("formatElapsed", () => {
  it("formats m:ss and h:mm:ss", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(999)).toBe("0:00");
    expect(formatElapsed(5_000)).toBe("0:05");
    expect(formatElapsed(65_000)).toBe("1:05");
    expect(formatElapsed(600_000)).toBe("10:00");
    expect(formatElapsed(3_725_000)).toBe("1:02:05");
  });

  it("clamps negative / non-finite to 0:00", () => {
    expect(formatElapsed(-500)).toBe("0:00");
    expect(formatElapsed(Number.NaN)).toBe("0:00");
  });
});

describe("currentStep", () => {
  it("shows the main agent's running tool", () => {
    expect(currentStep([act({}), tool("Bash", "running")])).toBe("Running Bash…");
  });

  it("finds an in-flight tool behind a finished one (parallel calls)", () => {
    expect(currentStep([tool("Read", "running"), tool("Grep", "completed")])).toBe("Running Read…");
  });

  it("defaults to Thinking… when no tool is running", () => {
    expect(currentStep([])).toBe("Thinking…");
    expect(currentStep([tool("Bash", "completed")])).toBe("Thinking…");
  });

  it("ignores box-agent tools (D4)", () => {
    expect(currentStep([tool("Bash", "running", "research")])).toBe("Thinking…");
  });

  it("does not look past a turn boundary", () => {
    const stale = tool("Bash", "running");
    const result = act({ kind: "session", title: "Turn complete" });
    expect(currentStep([stale, result, act({})])).toBe("Thinking…");
  });
});

describe("floatingPill (D7)", () => {
  it("visible while the main agent works, with the current step", () => {
    expect(
      floatingPill({ status: "running", pendingApprovals: 0, activities: [tool("Write", "running")] })
    ).toEqual({ tone: "working", label: "Agent is working", step: "Running Write…" });
  });

  it("hidden when not working", () => {
    for (const status of ["ready", "completed", "background_work", "interrupted", "failed", undefined]) {
      expect(floatingPill({ status, pendingApprovals: 0, activities: [] })).toBeNull();
    }
  });

  it("box activity/status never shows it (D4)", () => {
    expect(
      floatingPill({ status: "background_work", pendingApprovals: 0, activities: [tool("Bash", "running", "b1")] })
    ).toBeNull();
  });

  it("a pending permission request turns it amber — even when not working", () => {
    const approval = { tone: "approval", label: "Needs your approval" };
    expect(floatingPill({ status: "running", pendingApprovals: 1, activities: [] })).toEqual(approval);
    expect(floatingPill({ status: "background_work", pendingApprovals: 2, activities: [] })).toEqual(approval);
  });
});
