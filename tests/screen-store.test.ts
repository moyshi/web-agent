import { describe, it, expect, beforeEach } from "vitest";
import { screenStore } from "@/renderer/screen-store";

describe("client-side screen cache (data-goto navigation)", () => {
  beforeEach(() => {
    screenStore.clear();
  });

  it("registers, replaces and retrieves named screens", () => {
    screenStore.register("main", "<div id='slide-root'>A</div>");
    screenStore.register("wizard", "<div id='slide-root'>W</div>");
    screenStore.register("main", "<div id='slide-root'>B</div>");
    expect(screenStore.get("main")).toBe("<div id='slide-root'>B</div>");
    expect(screenStore.get("wizard")).toBe("<div id='slide-root'>W</div>");
  });

  it("an unknown screen is undefined", () => {
    expect(screenStore.get("non_existent_screen")).toBeUndefined();
  });
});
