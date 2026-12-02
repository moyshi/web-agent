import { describe, expect, it } from "vitest";
import {
  initialPanelState,
  panelReducer,
  readAutoOpen,
  type PanelAction,
  type PanelState,
} from "@/app/session/[id]/state/activity-panel-auto";

const run = (actions: PanelAction[], from: PanelState = initialPanelState) => actions.reduce(panelReducer, from);

describe("Activity panel auto open/close", () => {
  it("a main send opens the closed panel, the turn's end closes it", () => {
    const opened = run([{ type: "main_sent", autoOpen: true }]);
    expect(opened).toEqual({ open: true, autoOpened: true });
    expect(panelReducer(opened, { type: "main_idle" })).toEqual({ open: false, autoOpened: false });
  });

  it("switch off: a send leaves the panel closed", () => {
    expect(run([{ type: "main_sent", autoOpen: false }])).toEqual(initialPanelState);
  });

  it("a panel the user opened stays open after the turn", () => {
    const s = run([{ type: "user_open" }, { type: "main_sent", autoOpen: true }, { type: "main_idle" }]);
    expect(s.open).toBe(true);
  });

  it("restored-open panel stays open after the turn", () => {
    const s = run([{ type: "restore", open: true }, { type: "main_sent", autoOpen: true }, { type: "main_idle" }]);
    expect(s.open).toBe(true);
  });

  it("manual toggle during the run cancels the auto close", () => {
    // closed by hand, reopened by hand → stays open
    const s = run([
      { type: "main_sent", autoOpen: true },
      { type: "toggle" },
      { type: "toggle" },
      { type: "main_idle" },
    ]);
    expect(s.open).toBe(true);
    // closed by hand → stays closed (no reopen at the end)
    expect(run([{ type: "main_sent", autoOpen: true }, { type: "toggle" }, { type: "main_idle" }]).open).toBe(false);
  });

  it("flipping the switch during the run keeps the panel open", () => {
    const s = run([{ type: "main_sent", autoOpen: true }, { type: "manual" }, { type: "main_idle" }]);
    expect(s.open).toBe(true);
  });

  it("idle without an auto open changes nothing", () => {
    expect(run([{ type: "main_idle" }])).toEqual(initialPanelState);
  });

  it("switch is on unless stored as off", () => {
    expect(readAutoOpen(null)).toBe(true);
    expect(readAutoOpen("1")).toBe(true);
    expect(readAutoOpen("0")).toBe(false);
  });
});
