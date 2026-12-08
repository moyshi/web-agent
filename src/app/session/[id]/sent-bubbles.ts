/**
 * Sent canvas text floats above its own text box for 5 s.
 *
 * The canvas runtime reports, with each canvas.submit, the text boxes the
 * user typed in and sent: [{ text, key, rect }] with rects in the main
 * canvas iframe's viewport (a box page's are already offset by the main
 * runtime). The bubbles are drawn HERE, in a fixed overlay over the iframe,
 * because the agent's next save reloads the iframe ~150 ms later.
 *
 * Each bubble starts inside its box and rises to sit just above it, stays,
 * then fades. Several sends from the same box stack (newest lowest, max 3).
 */

export interface SentRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SentText {
  text: string;
  /** Identifies the text box across reloads (name / id / position). */
  key: string;
  rect: SentRect;
}

export const BUBBLE_MS = 5000;
export const BUBBLE_MAX_PER_BOX = 3;
/** Bottom of the newest bubble sits this far above its box. */
export const BUBBLE_GAP_BOX = 6;
/** Space between stacked bubbles. */
export const BUBBLE_GAP_STACK = 4;
const MAX_ITEMS = 10;
const MAX_TEXT = 2000;

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** The `sent` list of a canvas.submit message, validated (anything else → []). */
export function parseSentTexts(raw: unknown): SentText[] {
  if (!Array.isArray(raw)) return [];
  const out: SentText[] = [];
  for (const item of raw) {
    if (out.length >= MAX_ITEMS) break;
    if (!item || typeof item !== "object") continue;
    const { text, key, rect } = item as Record<string, unknown>;
    if (typeof text !== "string" || !text.trim() || !rect || typeof rect !== "object") continue;
    const r = rect as Record<string, unknown>;
    if (!finite(r.left) || !finite(r.top) || !finite(r.width) || !finite(r.height) || r.width <= 0 || r.height <= 0) continue;
    out.push({
      text: text.slice(0, MAX_TEXT),
      key: typeof key === "string" ? key : "",
      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
    });
  }
  return out;
}

/** The `sent` list of a canvas.sent_move message: [{ key, rect }] (no text needed). */
export function parseSentMoves(raw: unknown): { key: string; rect: SentRect }[] {
  if (!Array.isArray(raw)) return [];
  return parseSentTexts(raw.map((m) => (m && typeof m === "object" ? { ...m, text: "·" } : m)))
    .filter((m) => m.key)
    .map(({ key, rect }) => ({ key, rect }));
}

/** A rect in the iframe's viewport → the host page's viewport (iframe rect + its border). */
export function toHostRect(rect: SentRect, frame: { left: number; top: number }, border = { left: 0, top: 0 }): SentRect {
  return {
    left: rect.left + frame.left + border.left,
    top: rect.top + frame.top + border.top,
    width: rect.width,
    height: rect.height,
  };
}

/**
 * Tops of a box's stacked bubbles, newest first: the newest sits
 * BUBBLE_GAP_BOX above the box, each older one above the previous.
 */
export function stackTops(boxTop: number, heightsNewestFirst: number[]): number[] {
  const tops: number[] = [];
  let bottom = boxTop - BUBBLE_GAP_BOX;
  for (const h of heightsNewestFirst) {
    const top = bottom - h;
    tops.push(top);
    bottom = top - BUBBLE_GAP_STACK;
  }
  return tops;
}

/** Adds the newest bubble to a box's stack (newest first); keeps max, returns the dropped ones. */
export function pushStack<T>(stack: T[], item: T, max = BUBBLE_MAX_PER_BOX): { stack: T[]; dropped: T[] } {
  const all = [item, ...stack];
  return { stack: all.slice(0, max), dropped: all.slice(max) };
}

/** The fly-in / stay / fade keyframes; dy = from the in-box start to the final spot. */
export function bubbleKeyframes(dx: number, dy: number): Keyframe[] {
  const from = `translate(${dx}px, ${dy}px)`;
  return [
    { transform: `${from} scale(.96)`, opacity: 0.2, offset: 0 },
    { transform: `${from} scale(1)`, opacity: 1, offset: 0.03, easing: "cubic-bezier(.2,.8,.2,1)" },
    { transform: "none", opacity: 1, offset: 0.07 },
    { transform: "none", opacity: 1, offset: 0.88 },
    { transform: "translateY(-6px)", opacity: 0, offset: 1 },
  ];
}

// ── DOM (host page) ──────────────────────────────────────────────────────

interface Bubble {
  el: HTMLDivElement;
  height: number;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One stack per text box: its bubbles (newest first) and the box's rect in
 * the main canvas iframe's viewport. The host position is recomputed from
 * the CURRENT iframe rect, so the bubbles follow the box when the canvas
 * moves or resizes (the Activity panel opening) and when the page reports
 * the box's new spot (canvas.sent_move).
 */
interface Stack {
  bubbles: Bubble[];
  anchor: SentRect;
}

const stacks = new Map<string, Stack>();
let layer: HTMLDivElement | null = null;
let watchRaf = 0;
let lastFrameRect = "";

function overlay(): HTMLDivElement {
  if (layer && layer.isConnected) return layer;
  layer = document.createElement("div");
  layer.setAttribute("data-sent-bubbles", "");
  layer.setAttribute("aria-hidden", "true");
  layer.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:40;overflow:hidden";
  document.body.appendChild(layer);
  return layer;
}

function reducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/** The current main canvas iframe (a save replaces the element). */
function mainFrame(): HTMLIFrameElement | null {
  return document.querySelector<HTMLIFrameElement>("iframe[data-canvas-frame='true']");
}

function frameOrigin(frame: HTMLIFrameElement | null): { left: number; top: number } | null {
  if (!frame) return null;
  const r = frame.getBoundingClientRect();
  return { left: r.left + (frame.clientLeft || 0), top: r.top + (frame.clientTop || 0) };
}

/** Puts a stack's bubbles above its box at the box's current host position. */
function layoutStack(stack: Stack, origin: { left: number; top: number }) {
  const rect = toHostRect(stack.anchor, origin);
  const tops = stackTops(rect.top, stack.bubbles.map((b) => b.height));
  stack.bubbles.forEach((b, i) => {
    b.el.style.left = `${rect.left}px`;
    b.el.style.maxWidth = `${rect.width}px`;
    b.el.style.top = `${tops[i]}px`;
  });
}

/** While bubbles are shown, follow the canvas iframe when it moves or resizes. */
function watchFrame() {
  watchRaf = 0;
  if (!stacks.size) {
    lastFrameRect = "";
    return;
  }
  const frame = mainFrame();
  if (frame) {
    const r = frame.getBoundingClientRect();
    const sig = `${r.left},${r.top},${r.width},${r.height}`;
    if (sig !== lastFrameRect) {
      lastFrameRect = sig;
      const origin = frameOrigin(frame);
      if (origin) stacks.forEach((s) => layoutStack(s, origin));
    }
  }
  watchRaf = requestAnimationFrame(watchFrame);
}

function removeBubble(stackKey: string, b: Bubble) {
  clearTimeout(b.timer);
  b.el.remove();
  const stack = stacks.get(stackKey);
  if (!stack) return;
  stack.bubbles = stack.bubbles.filter((x) => x !== b);
  if (!stack.bubbles.length) stacks.delete(stackKey);
}

const stackKeyOf = (box: string | undefined, key: string) => `${box ?? ""}|${key}`;

/**
 * Draws one bubble per sent text over the canvas. `frame`: the main canvas
 * iframe (its rect converts the iframe-viewport rects); `box` keeps stacks
 * of different sub-agent boxes apart.
 */
export function showSentBubbles(items: SentText[], frame: HTMLIFrameElement, box?: string): void {
  if (!items.length || typeof document === "undefined") return;
  const origin = frameOrigin(frame)!;
  const still = reducedMotion();
  const root = overlay();

  for (const item of items) {
    const rect = toHostRect(item.rect, origin);
    const stackKey = stackKeyOf(box, item.key || `@${Math.round(item.rect.left)},${Math.round(item.rect.top)}`);

    const el = document.createElement("div");
    el.textContent = item.text;
    el.style.cssText = [
      "position:absolute",
      `left:${rect.left}px`,
      `top:${rect.top}px`,
      `max-width:${rect.width}px`,
      "box-sizing:border-box",
      "background:var(--card)",
      "color:var(--foreground)",
      "border:1px solid var(--primary)",
      "border-radius:12px",
      "padding:5px 12px",
      "font-size:14px",
      "line-height:1.4",
      "box-shadow:0 6px 24px rgba(0,0,0,.5)",
      "white-space:pre-wrap",
      "overflow-wrap:anywhere",
      "display:-webkit-box",
      "-webkit-box-orient:vertical",
      "-webkit-line-clamp:3",
      "overflow:hidden",
      "pointer-events:none",
    ].join(";");
    root.appendChild(el);
    const height = el.offsetHeight;

    const bubble: Bubble = { el, height, timer: setTimeout(() => removeBubble(stackKey, bubble), BUBBLE_MS) };
    const prev = stacks.get(stackKey);
    const { stack: bubbles, dropped } = pushStack(prev?.bubbles ?? [], bubble);
    const stack: Stack = { bubbles, anchor: item.rect };
    stacks.set(stackKey, stack);
    dropped.forEach((b) => removeBubble(stackKey, b));

    // Newest above the box, older ones pushed up (they glide; the newest
    // takes its spot at once and flies there from inside the box).
    layoutStack(stack, origin);
    if (!still) {
      void el.offsetHeight;
      el.style.transition = "top .25s ease-out, left .25s ease-out";
      const startTop = rect.top + rect.height / 2 - height / 2;
      const finalTop = parseFloat(el.style.top);
      if (typeof el.animate === "function") {
        el.animate(bubbleKeyframes(0, startTop - finalTop), { duration: BUBBLE_MS, easing: "linear", fill: "both" });
      }
    }
  }
  if (!watchRaf && typeof requestAnimationFrame === "function") watchRaf = requestAnimationFrame(watchFrame);
}

/** canvas.sent_move: the page reports where the sent boxes are now (it resized). */
export function moveSentBubbles(moves: { key: string; rect: SentRect }[], box?: string): void {
  if (!moves.length || typeof document === "undefined") return;
  const origin = frameOrigin(mainFrame());
  if (!origin) return;
  for (const m of moves) {
    const stack = stacks.get(stackKeyOf(box, m.key));
    if (!stack) continue;
    stack.anchor = m.rect;
    layoutStack(stack, origin);
  }
}

