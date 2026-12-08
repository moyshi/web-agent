/**
 * First-run tour: the steps and the pure logic behind the overlay
 * (src/app/session/[id]/components/first-run-tour.tsx). Shown once per
 * install (prefs.json `tourSeen`, set when it is finished or skipped), only
 * after the login check passed; "Replay tour" / "Ask how it works" in the
 * header's Help menu open it again. Labels match docs/how-it-works.md
 * ("First-run tour").
 */

export interface TourStep {
  id: "canvas" | "sessions" | "activity" | "ask";
  title: string;
  body: string;
  /** CSS selectors tried in order; none on screen → a centered card. */
  anchors: string[];
  /** A panel toggle (aria-pressed) the card's "Open it" button clicks when closed. */
  toggle?: string;
}

export const TOUR_STEPS: readonly TourStep[] = [
  {
    id: "canvas",
    title: "The canvas is the agent's screen",
    body: "It answers by drawing here. You reply by clicking or typing on it.",
    anchors: ['[data-tour="canvas"]'],
  },
  {
    id: "sessions",
    title: "Left panel: your sessions",
    body: "Open it with this button (or Ctrl+B) to switch between past sessions or start a new one.",
    anchors: ['[data-tour="sessions-toggle"]'],
    toggle: '[data-tour="sessions-toggle"]',
  },
  {
    id: "activity",
    title: "Right panel: what the agent is doing",
    body: "Open it with this button (or Ctrl+Alt+B) to watch thinking, tools and sub-agents, message them, and press ■ to stop a run.",
    anchors: ['[data-tour="activity-toggle"]'],
    toggle: '[data-tour="activity-toggle"]',
  },
  {
    id: "ask",
    title: "Questions? Ask the agent",
    body: "Ask anything about web-agent: the agent answers on the canvas. Missing a feature or found a bug? It helps you report it on GitHub.",
    anchors: [],
  },
];

export const ASK_STEP = TOUR_STEPS.findIndex((s) => s.id === "ask");
export const TOUR_LABELS = {
  replay: "Replay tour",
  ask: "Ask how it works",
  report: "Report a problem or idea",
  github: "web-agent on GitHub",
} as const;

/** The public repo (matches package.json "repository" / "bugs" and docs/how-it-works.md). */
export const GITHUB_REPO_URL = "https://github.com/moyshi/web-agent";

/** Help menu → "Report a problem or idea": the message sent to the main agent. */
export const REPORT_PROBLEM_PROMPT =
  "I want to report a bug or suggest a feature for web-agent. Help me describe it clearly and turn it into a GitHub issue.";

/** Clamps a step index into the tour. */
export function clampStep(step: number, count = TOUR_STEPS.length): number {
  if (!Number.isFinite(step)) return 0;
  return Math.min(Math.max(0, Math.trunc(step)), count - 1);
}

export function isLastStep(step: number, count = TOUR_STEPS.length): boolean {
  return clampStep(step, count) === count - 1;
}

/** Opens by itself only once: login check passed, prefs loaded, not seen yet. */
export function shouldAutoOpen(s: { authAllowed: boolean; tourSeen: boolean | null }): boolean {
  return s.authAllowed && s.tourSeen === false;
}

export interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface Viewport {
  width: number;
  height: number;
}

/** The highlight around an anchor: padded, clamped inside the window. */
export function spotlightRect(anchor: Rect, vp: Viewport, pad = 6): Rect | null {
  const left = Math.max(2, anchor.left - pad);
  const top = Math.max(2, anchor.top - pad);
  const right = Math.min(vp.width - 2, anchor.left + anchor.width + pad);
  const bottom = Math.min(vp.height - 2, anchor.top + anchor.height + pad);
  if (right - left < 4 || bottom - top < 4) return null; // off screen / collapsed
  return { left, top, width: right - left, height: bottom - top };
}

export type Placement = "below" | "above" | "left" | "right" | "center";

/**
 * Where the step card goes next to the highlight: below, above, left, right
 * (first that fits), else centered in the window (a big anchor like the
 * canvas). No highlight → centered.
 */
export function placeCard(
  spot: Rect | null,
  card: { width: number; height: number },
  vp: Viewport,
  gap = 12,
  margin = 12
): { top: number; left: number; placement: Placement } {
  const center = {
    top: Math.max(margin, (vp.height - card.height) / 2),
    left: Math.max(margin, (vp.width - card.width) / 2),
    placement: "center" as const,
  };
  if (!spot) return center;
  const clampX = (x: number) => Math.min(Math.max(margin, x), Math.max(margin, vp.width - card.width - margin));
  const clampY = (y: number) => Math.min(Math.max(margin, y), Math.max(margin, vp.height - card.height - margin));
  const midX = spot.left + spot.width / 2 - card.width / 2;
  const midY = spot.top + spot.height / 2 - card.height / 2;
  const below = spot.top + spot.height + gap;
  if (below + card.height + margin <= vp.height) return { top: below, left: clampX(midX), placement: "below" };
  const above = spot.top - gap - card.height;
  if (above >= margin) return { top: above, left: clampX(midX), placement: "above" };
  const left = spot.left - gap - card.width;
  if (left >= margin) return { top: clampY(midY), left, placement: "left" };
  const right = spot.left + spot.width + gap;
  if (right + card.width + margin <= vp.width) return { top: clampY(midY), left: right, placement: "right" };
  return center;
}
