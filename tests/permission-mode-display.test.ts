import { describe, it, expect } from "vitest";
import { modeInEffectText } from "@/app/session/[id]/components/permission-drawer";
import { permissionModeLabel } from "@/app/session/[id]/components/session-header";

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

describe("Header: Permissions button label = mode in effect", () => {
  it("short names for the known modes", () => {
    expect(permissionModeLabel("default")).toBe("Ask");
    expect(permissionModeLabel("acceptEdits")).toBe("Edits");
    expect(permissionModeLabel("plan")).toBe("Plan");
    expect(permissionModeLabel("auto")).toBe("Auto");
    expect(permissionModeLabel("bypassPermissions")).toBe("Bypass");
  });
  it("an unknown mode shows as reported", () => {
    expect(permissionModeLabel("dontAsk")).toBe("dontAsk");
  });
  it("no mode yet → Permissions", () => {
    expect(permissionModeLabel(undefined)).toBe("Permissions");
    expect(permissionModeLabel("")).toBe("Permissions");
  });
});
