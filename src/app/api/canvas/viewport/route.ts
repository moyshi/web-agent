import { NextResponse } from "next/server";
import { defaultEngine } from "@/agent/engine";
import { requireLoopback } from "@/transport/loopback-auth";
import { MAIN_BOX, normalizeBox } from "@/agent/box-names";

/**
 * Viewport awareness (canvas protocol):
 * The canvas iframe measures itself (on load + resize) and reports its live
 * pixel size here. The adapter stores the latest size per session and
 * includes it in render tool results, so the agent always knows the actual
 * screen it is rendering into.
 */

const lastReports = new Map<string, number>();
const REPORT_DEBOUNCE_MS = 750;

export async function POST(request: Request) {
  const denied = requireLoopback(request);
  if (denied) return denied;

  try {
    const body = await request.json();
    const { sessionId, width, height, box: rawBox, hidden } = body ?? {};
    if (!sessionId) {
      return NextResponse.json({ error: "Missing sessionId" }, { status: 400 });
    }
    let box: string;
    try {
      box = normalizeBox(rawBox);
    } catch (err: any) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    const isHidden = box !== MAIN_BOX && hidden === true;
    const w = Math.round(Number(width));
    const h = Math.round(Number(height));
    // A hidden box may report 0×0 — the store keeps its last-known size.
    const sizeOk = Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0;
    if (!sizeOk && !isHidden) {
      return NextResponse.json({ error: "Invalid viewport dimensions" }, { status: 400 });
    }

    const now = Date.now();
    const debounceKey = `${sessionId}#${box}#${isHidden ? "h" : "v"}`;
    const last = lastReports.get(debounceKey);
    if (last && now - last < REPORT_DEBOUNCE_MS) {
      return NextResponse.json({ status: "debounced" });
    }
    lastReports.set(debounceKey, now);
    if (lastReports.size > 200) {
      for (const [k, t] of lastReports.entries()) {
        if (now - t > 30000) lastReports.delete(k);
      }
    }

    const size = { width: sizeOk ? w : 0, height: sizeOk ? h : 0, ...(isHidden ? { hidden: true } : {}) };
    defaultEngine.setCanvasViewport(sessionId, size, box);
    return NextResponse.json({ status: "ok", box, viewport: defaultEngine.getCanvasViewport(sessionId, box) ?? size });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || String(err) },
      { status: 500 }
    );
  }
}
