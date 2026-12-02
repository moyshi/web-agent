import { describe, it, expect } from "vitest";
import { modeInEffectText } from "@/app/session/[id]/components/permission-drawer";

describe("Permissions drawer: mode in effect line", () => {
  it("not chosen, before any query", () => {
    expect(modeInEffectText(undefined, undefined)).toBe("Claude Code picks the mode at the next query.");
  });
  it("not chosen, Claude Code picked it", () => {
    expect(modeInEffectText(undefined, "default")).toBe("In effect: default (picked by Claude Code).");
  });
  it("chosen and in effect", () => {
    expect(modeInEffectText("auto", "auto")).toBe("In effect: auto.");
  });
  it("chosen but another mode in effect (auto unavailable, or changed mid-query)", () => {
    expect(modeInEffectText("auto", "default")).toContain("In effect: default. Your choice (auto)");
  });
  it("chosen, no query yet", () => {
    expect(modeInEffectText("plan", undefined)).toContain("Chosen: plan.");
  });
});
