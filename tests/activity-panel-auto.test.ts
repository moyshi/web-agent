import { describe, expect, it } from "vitest";
import {
  initialPanelState,
  panelReducer,
  persistedOpen,
  type PanelAction,
  type PanelState,
} from "@/app/session/[id]/state/activity-panel-auto";

const run = (actions: PanelAction[], from: PanelState = initialPanelState) => actions.reduce(panelReducer, from);
const closed: PanelState = { open: false, autoOpened: false };

describe("Activity panel auto open/close", () => {
  it("open by default (before prefs load)", () => {
    expect(initialPanelState).toEqual({ open: true, autoOpened: false });
  });

  it("a main send opens the closed panel, the turn's end closes it", () => {
    const opened = run([{ type: "main_sent", autoOpen: true }], closed);
    expect(opened).toEqual({ open: true, autoOpened: true });
    expect(panelReducer(opened, { type: "main_idle" })).toEqual({ open: false, autoOpened: false });
  });

  it("switch off: a send leaves the panel closed", () => {
    expect(run([{ type: "main_sent", autoOpen: false }], closed)).toEqual(closed);
  });

  it("a panel the user opened stays open after the turn", () => {
    const s = run([{ type: "user_open" }, { type: "main_sent", autoOpen: true }, { type: "main_idle" }], closed);
    expect(s.open).toBe(true);
  });

  it("restored-open panel stays open after the turn", () => {
    const s = run([{ type: "restore", open: true }, { type: "main_sent", autoOpen: true }, { type: "main_idle" }]);
    expect(s.open).toBe(true);
  });

  it("manual toggle during the run cancels the auto close", () => {
    // closed by hand, reopened by hand → stays open
    const s = run(
      [{ type: "main_sent", autoOpen: true }, { type: "toggle" }, { type: "toggle" }, { type: "main_idle" }],
      closed
    );
    expect(s.open).toBe(true);
    // closed by hand → stays closed (no reopen at the end)
    expect(run([{ type: "main_sent", autoOpen: true }, { type: "toggle" }, { type: "main_idle" }], closed).open).toBe(
      false
    );
  });

  it("flipping the switch during the run keeps the panel open", () => {
    const s = run([{ type: "main_sent", autoOpen: true }, { type: "manual" }, { type: "main_idle" }], closed);
    expect(s.open).toBe(true);
  });

  it("idle without an auto open changes nothing", () => {
    expect(run([{ type: "main_idle" }])).toEqual(initialPanelState);
    expect(run([{ type: "main_idle" }], closed)).toEqual(closed);
  });
});

describe("Activity panel persistence rules", () => {
  const stored = (action: PanelAction, from: PanelState) => persistedOpen(action, panelReducer(from, action));

  it("manual open/close is stored", () => {
    expect(stored({ type: "toggle" }, initialPanelState)).toBe(false);
    expect(stored({ type: "toggle" }, closed)).toBe(true);
    expect(stored({ type: "user_open" }, closed)).toBe(true);
  });

  it("auto open/close, restore and the switch are never stored", () => {
    const autoOpened = panelReducer(closed, { type: "main_sent", autoOpen: true });
    expect(stored({ type: "main_sent", autoOpen: true }, closed)).toBeUndefined();
    expect(stored({ type: "main_idle" }, autoOpened)).toBeUndefined();
    expect(stored({ type: "restore", open: false }, initialPanelState)).toBeUndefined();
    expect(stored({ type: "manual" }, autoOpened)).toBeUndefined();
  });
});
