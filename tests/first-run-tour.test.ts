/**
 * First-run tour: `tourSeen` in the app prefs file (default false, kept next
 * to other prefs, validated PATCH) and the pure step / placement helpers.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { describe, expect, it } from "vitest";
import { getTourSeen, parseTourSeen, setSidebarPrefs, getSidebarPrefs, setTourSeen } from "@/agent/app-prefs";
import { GET as getPrefs, PATCH as patchPrefs } from "@/app/api/prefs/route";
import {
  ASK_STEP,
  GITHUB_REPO_URL,
  REPORT_PROBLEM_PROMPT,
  TOUR_LABELS,
  TOUR_STEPS,
  clampStep,
  isLastStep,
  placeCard,
  shouldAutoOpen,
  spotlightRect,
} from "@/lib/first-run-tour";
import { buildWelcomeSlideHtml } from "@/agent/welcome-slide";

function tempFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-tour-prefs-")), "prefs.json");
}

const req = (url: string, init?: RequestInit) =>
  new Request(`http://127.0.0.1:3000${url}`, {
    ...init,
    headers: { host: "127.0.0.1:3000", "content-type": "application/json", ...(init?.headers ?? {}) },
  });

describe("tourSeen pref", () => {
  it("is false when missing or not a boolean", () => {
    const file = tempFile();
    expect(getTourSeen(file)).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ tourSeen: "yes" }));
    expect(getTourSeen(file)).toBe(false);
  });

  it("stores true and keeps the other prefs", () => {
    const file = tempFile();
    setSidebarPrefs({ width: 300 }, file);
    setTourSeen(true, file);
    expect(getTourSeen(file)).toBe(true);
    expect(getSidebarPrefs(file).width).toBe(300);
    setSidebarPrefs({ open: false }, file);
    expect(getTourSeen(file)).toBe(true);
  });

  it("parseTourSeen accepts booleans only", () => {
    expect(parseTourSeen(true)).toBe(true);
    expect(() => parseTourSeen("true")).toThrow(/boolean/);
  });

  it("GET / PATCH /api/prefs read and write it", async () => {
    const before = await (await getPrefs(req("/api/prefs"))).json();
    expect(before.tourSeen).toBe(false);
    const res = await patchPrefs(req("/api/prefs", { method: "PATCH", body: JSON.stringify({ tourSeen: true }) }));
    expect(res.status).toBe(200);
    expect((await res.json()).tourSeen).toBe(true);
    const after = await (await getPrefs(req("/api/prefs"))).json();
    expect(after.tourSeen).toBe(true);
    const bad = await patchPrefs(req("/api/prefs", { method: "PATCH", body: JSON.stringify({ tourSeen: 1 }) }));
    expect(bad.status).toBe(400);
  });
});

describe("tour steps", () => {
  it("has at most 4 steps, the last one is Ask", () => {
    expect(TOUR_STEPS.length).toBeLessThanOrEqual(4);
    expect(ASK_STEP).toBe(TOUR_STEPS.length - 1);
    expect(isLastStep(ASK_STEP)).toBe(true);
    expect(isLastStep(0)).toBe(false);
  });

  it("walks canvas → left panel → right panel → ask, and the panel steps can open their panel", () => {
    expect(TOUR_STEPS.map((s) => s.id)).toEqual(["canvas", "sessions", "activity", "ask"]);
    const header = fs.readFileSync(path.join(process.cwd(), "src/app/session/[id]/components/session-header.tsx"), "utf8");
    for (const id of ["sessions", "activity"] as const) {
      const step = TOUR_STEPS.find((s) => s.id === id)!;
      expect(step.toggle).toBe(`[data-tour="${id}-toggle"]`);
      expect(header).toContain(`tourId="${id}-toggle"`);
    }
  });

  it("clamps step indexes", () => {
    expect(clampStep(-3)).toBe(0);
    expect(clampStep(99)).toBe(TOUR_STEPS.length - 1);
    expect(clampStep(NaN)).toBe(0);
    expect(clampStep(1.7)).toBe(1);
  });

  it("opens by itself only after login and when not seen", () => {
    expect(shouldAutoOpen({ authAllowed: true, tourSeen: false })).toBe(true);
    expect(shouldAutoOpen({ authAllowed: false, tourSeen: false })).toBe(false);
    expect(shouldAutoOpen({ authAllowed: true, tourSeen: true })).toBe(false);
    expect(shouldAutoOpen({ authAllowed: true, tourSeen: null })).toBe(false); // prefs not loaded / failed
  });

  it("labels match the help doc", () => {
    const doc = fs.readFileSync(path.join(process.cwd(), "docs", "how-it-works.md"), "utf8");
    expect(doc).toContain(`**${TOUR_LABELS.replay}**`);
    expect(doc).toContain(`**${TOUR_LABELS.ask}**`);
    expect(doc).toContain(`**${TOUR_LABELS.report}**`);
    expect(doc).toContain(`**${TOUR_LABELS.github}**`);
  });

  it("points bug reports at the public repo, with a prefilled new-issue link the user submits", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
    expect(pkg.bugs.url).toBe(`${GITHUB_REPO_URL}/issues`);
    expect(pkg.repository.url).toContain(GITHUB_REPO_URL.replace("https://", ""));
    const doc = fs.readFileSync(path.join(process.cwd(), "docs", "how-it-works.md"), "utf8");
    expect(doc).toContain(`${GITHUB_REPO_URL}/issues/new?title=`);
    expect(doc).toMatch(/Never post or submit the issue yourself/);
    expect(REPORT_PROBLEM_PROMPT).toMatch(/GitHub issue/);
  });
});

describe("spotlight + card placement", () => {
  const vp = { width: 1000, height: 700 };
  const card = { width: 360, height: 200 };

  it("pads the spotlight and clamps it into the window", () => {
    expect(spotlightRect({ top: 0, left: 0, width: 1000, height: 48 }, vp)).toEqual({
      top: 2,
      left: 2,
      width: 996,
      height: 52,
    });
    expect(spotlightRect({ top: 800, left: 10, width: 50, height: 50 }, vp)).toBeNull();
  });

  it("puts the card below a header-like anchor", () => {
    const p = placeCard({ top: 2, left: 2, width: 996, height: 52 }, card, vp);
    expect(p.placement).toBe("below");
    expect(p.top).toBe(66);
    expect(p.left).toBe(320);
  });

  it("puts the card left of a right-side panel", () => {
    const p = placeCard({ top: 50, left: 640, width: 360, height: 650 }, card, vp);
    expect(p.placement).toBe("left");
    expect(p.left).toBe(640 - 12 - 360);
  });

  it("centers on a full-window anchor or no anchor", () => {
    expect(placeCard({ top: 50, left: 0, width: 1000, height: 650 }, card, vp).placement).toBe("center");
    expect(placeCard(null, card, vp)).toEqual({ top: 250, left: 320, placement: "center" });
  });
});

describe("welcome starter", () => {
  it("offers the demo starter", () => {
    const html = buildWelcomeSlideHtml("opus");
    expect(html).toContain("Show me what you can do");
    expect(html).toContain("A short live demo of web-agent on this canvas");
  });
});
