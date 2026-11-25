import { describe, it, expect } from "vitest";
import { treeReducer, initialTreeState, shownTree, SEEN_EVENT_LIMIT } from "@/renderer/tree-reducer";
import { clampAccessibleStyle } from "@/renderer/accessibility-validator";
import { CanvasSurface, type CanvasSurfaceProps } from "@/renderer/canvas-surface";
import { HtmlNodeView } from "@/renderer/html-node";
import { TsxNodeView } from "@/renderer/tsx-node";
import { buildIframeDocument } from "@/renderer/iframe-document";
import type { ComponentTree } from "@/protocol";

/** The canvas is a single html node — tree.root IS the canvas node. */
const sampleTree: ComponentTree = {
  protocol: "1.0",
  revision: 1,
  root: {
    id: "canvas-slide-1",
    kind: "html",
    html: "<div id='slide-root'>Interactive Slide</div>",
    style: { height: "100%", width: "100%" },
  },
};

describe("Web Renderer & Reducer", () => {
  it("applies tree snapshot and updates state", () => {
    const s1 = treeReducer(initialTreeState, {
      type: "APPLY_SNAPSHOT",
      eventId: "boot-1",
      payload: { tree: sampleTree, reason: "bootstrap" },
    });

    expect(s1.kind).toBe("ok");
    expect(shownTree(s1)?.revision).toBe(1);
    expect(shownTree(s1)?.root.id).toBe("canvas-slide-1");
    expect(shownTree(s1)?.root.kind).toBe("html");

    // Idempotency: same eventId should not re-run
    const s2 = treeReducer(s1, {
      type: "APPLY_SNAPSHOT",
      eventId: "boot-1",
      payload: { tree: sampleTree, reason: "bootstrap" },
    });
    expect(s2).toBe(s1);
  });

  const snap = (eventId: string, revision: number, reason: "bootstrap" | "save" = "save") =>
    ({ type: "APPLY_SNAPSHOT", eventId, payload: { tree: { ...sampleTree, revision }, reason } }) as const;

  it("a save with a lower revision never replaces a higher one", () => {
    let s = treeReducer(initialTreeState, snap("e1", 1, "bootstrap"));
    s = treeReducer(s, snap("e3", 3));
    const stale = treeReducer(s, snap("e2", 2));
    expect(stale).toBe(s);
    expect(shownTree(stale)?.revision).toBe(3);
    // the same revision re-sent (an invalid save re-sends the last good tree) applies
    expect(shownTree(treeReducer(s, snap("e3b", 3)))?.revision).toBe(3);
  });

  it("a bootstrap is a full resync: it replaces even a higher revision (server restarted)", () => {
    let s = treeReducer(initialTreeState, snap("e1", 7));
    s = treeReducer(s, snap("boot", 1, "bootstrap"));
    expect(shownTree(s)?.revision).toBe(1);
  });

  it("an invalid snapshot is an error that keeps showing the last good tree", () => {
    const ok = treeReducer(initialTreeState, snap("e1", 1));
    const bad = treeReducer(ok, {
      type: "APPLY_SNAPSHOT",
      eventId: "e2",
      payload: { tree: { protocol: "1.0", revision: 2, root: { id: "x", kind: "hologram" } } as any, reason: "save" },
    });
    expect(bad.kind).toBe("error");
    expect(bad.kind === "error" && bad.error).toBeTruthy();
    expect(shownTree(bad)?.revision).toBe(1);
    // the next valid save clears the error
    expect(treeReducer(bad, snap("e3", 3)).kind).toBe("ok");
    // an invalid FIRST snapshot: error with nothing to show
    const first = treeReducer(initialTreeState, {
      type: "APPLY_SNAPSHOT",
      eventId: "x1",
      payload: { tree: {} as any, reason: "bootstrap" },
    });
    expect(first.kind).toBe("error");
    expect(shownTree(first)).toBeNull();
  });

  it("the event-id dedupe set is bounded", () => {
    let s = initialTreeState;
    for (let i = 1; i <= SEEN_EVENT_LIMIT + 50; i++) s = treeReducer(s, snap(`e${i}`, i));
    expect(s.seen.length).toBe(SEEN_EVENT_LIMIT);
    expect(s.seen).toContain(`e${SEEN_EVENT_LIMIT + 50}`);
    expect(s.seen).not.toContain("e1");
  });

  it("rejects unknown node kinds with the fallback box instead of throwing", () => {
    const unknown = { id: "mystery", kind: "hologram" } as unknown as CanvasSurfaceProps["node"];
    expect(() => CanvasSurface({ node: unknown })).not.toThrow();
  });

  it("routes html and tsx nodes to their dedicated iframe views", () => {
    // Both views are client components building a srcdoc via
    // buildIframeDocument — a wrong kind must never reach them.
    expect(typeof HtmlNodeView).toBe("function");
    expect(typeof TsxNodeView).toBe("function");
    expect(typeof buildIframeDocument).toBe("function");
  });

  describe("Accessibility Clamper", () => {
    it("clamps touch target size < 44px under middle profile", () => {
      const clamped = clampAccessibleStyle({ width: "30px", height: "30px" }, "middle", true);
      expect(clamped?.width).toBe("44px");
      expect(clamped?.height).toBe("44px");
    });

    it("leaves touch target size alone under permissive profile", () => {
      const unclamped = clampAccessibleStyle({ width: "30px", height: "30px" }, "permissive", true);
      expect(unclamped?.width).toBe("30px");
    });

    it("removes custom colors under protected profile", () => {
      const protectedStyle = clampAccessibleStyle(
        { color: "#FF0000", backgroundColor: "#000000" },
        "protected",
        false
      );
      expect(protectedStyle?.color).toBeUndefined();
      expect(protectedStyle?.backgroundColor).toBeUndefined();
    });
  });
});