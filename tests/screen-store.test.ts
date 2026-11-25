import { describe, it, expect, beforeEach, vi } from "vitest";
import { screenStore } from "@/renderer/screen-store";

describe("Client-Side ScreenStore (Zero-Think Instant Navigation)", () => {
  beforeEach(() => {
    screenStore.clear();
  });

  it("registers and retrieves named screens", () => {
    const mainHtml = "<div id='slide-root'><h1>Command Center</h1></div>";
    screenStore.register("main", {
      title: "Command Center",
      html: mainHtml,
    });

    expect(screenStore.has("main")).toBe(true);
    const cached = screenStore.get("main");
    expect(cached?.screenId).toBe("main");
    expect(cached?.title).toBe("Command Center");
    expect(cached?.html).toBe(mainHtml);
  });

  it("switches screens instantaneously without server or LLM dispatch", () => {
    const listener = vi.fn();
    const unsubscribe = screenStore.subscribe(listener);

    screenStore.register("main", { title: "Command Center", html: "<div>Main</div>" });
    screenStore.register("wizard", { title: "Feature Wizard", html: "<div>Wizard</div>" });

    // Switch to wizard
    const success1 = screenStore.goTo("wizard");
    expect(success1).toBe(true);
    expect(screenStore.getActiveScreenId()).toBe("wizard");
    expect(listener).toHaveBeenCalledWith("wizard", expect.objectContaining({ title: "Feature Wizard" }));

    // Instant Zero-Think return to 'main'
    const success2 = screenStore.goTo("main");
    expect(success2).toBe(true);
    expect(screenStore.getActiveScreenId()).toBe("main");
    expect(listener).toHaveBeenCalledWith("main", expect.objectContaining({ title: "Command Center" }));

    unsubscribe();
  });

  it("returns false when navigating to non-existent screen", () => {
    const success = screenStore.goTo("non_existent_screen");
    expect(success).toBe(false);
  });
});
