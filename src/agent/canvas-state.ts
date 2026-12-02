/**
 * Agent Layer: Canvas State Store
 *
 * Per-(session, box) canvas truth for the live-canvas world. `box` defaults
 * to "main" (the main agent's canvas); sub-agent boxes use their name
 * (portal boxes):
 *  - last-good validated tree (what a failed save falls back to)
 *  - monotonic tree revision (every emitted snapshot bumps it)
 *  - latest reported iframe viewport (30-min TTL — stale sizes lie);
 *    boxes also carry a `hidden` flag (last-known size is kept, never 0×0)
 *  - box registry: which boxes are live / ended in this session
 */

import type { ComponentTree } from "@/protocol";
import { MAIN_BOX } from "./box-names";

const VIEWPORT_TTL_MS = 30 * 60 * 1000;

interface CanvasEntry {
  lastGood: ComponentTree;
  revision: number;
}

interface ViewportEntry {
  width: number;
  height: number;
  hidden: boolean;
  updatedAt: number;
}

export interface Viewport {
  width: number;
  height: number;
  hidden?: boolean;
}

export type BoxEndStatus = "completed" | "failed" | "stopped";

/**
 * A box's agent lifecycle in a session — exactly one of:
 *   running → ended(status) → running (a new agent bound to the same name) …
 * Only startBox / endBox move it; the revision is NOT stored here (the
 * box's last-good tree is its single source of truth).
 */
export type BoxLifecycle = { kind: "running" } | { kind: "ended"; status: BoxEndStatus };

/** A box as read by callers: its lifecycle + the revision the client should show (0 = nothing saved). */
export type BoxRecord = { name: string; revision: number } & BoxLifecycle;

function key(sessionId: string, box: string): string {
  return box === MAIN_BOX ? sessionId : `${sessionId}\u0000${box}`;
}

export class CanvasStateStore {
  private trees = new Map<string, CanvasEntry>();
  private viewports = new Map<string, ViewportEntry>();
  private boxes = new Map<string, Map<string, BoxLifecycle>>();

  public getLastGood(sessionId: string, box: string = MAIN_BOX): ComponentTree | undefined {
    return this.trees.get(key(sessionId, box))?.lastGood;
  }

  public setLastGood(sessionId: string, tree: ComponentTree, box: string = MAIN_BOX): void {
    this.trees.set(key(sessionId, box), { lastGood: tree, revision: tree.revision });
  }

  /** Next monotonic tree revision for a (session, box) (starts at 1). */
  public nextRevision(sessionId: string, box: string = MAIN_BOX): number {
    return (this.trees.get(key(sessionId, box))?.revision ?? 0) + 1;
  }

  /**
   * Stores the latest viewport reported by a canvas iframe. A hidden box
   * keeps its last-known size and only flips `hidden`.
   */
  public setViewport(
    sessionId: string,
    size: { width: number; height: number; hidden?: boolean },
    box: string = MAIN_BOX
  ): void {
    const k = key(sessionId, box);
    const hidden = size.hidden === true;
    const prev = this.viewports.get(k);
    const usable = size.width > 0 && size.height > 0;
    if (!usable && !prev) {
      if (hidden) this.viewports.set(k, { width: 0, height: 0, hidden, updatedAt: Date.now() });
      return;
    }
    this.viewports.set(k, {
      width: usable ? size.width : prev!.width,
      height: usable ? size.height : prev!.height,
      hidden,
      updatedAt: Date.now(),
    });
  }

  /** Latest known viewport (if fresh — 30-min TTL); undefined otherwise. */
  public getViewport(sessionId: string, box: string = MAIN_BOX): Viewport | undefined {
    const hit = this.viewports.get(key(sessionId, box));
    if (hit && Date.now() - hit.updatedAt < VIEWPORT_TTL_MS) {
      if (box === MAIN_BOX) return { width: hit.width, height: hit.height };
      return { width: hit.width, height: hit.height, hidden: hit.hidden };
    }
    return undefined;
  }

  // ------------------------------------------------------------ box registry

  /**
   * Transition (unknown | ended) → running: an agent was bound to the box.
   * Returns false (nothing changes) when the box is already running.
   */
  public startBox(sessionId: string, box: string): boolean {
    let map = this.boxes.get(sessionId);
    if (!map) {
      map = new Map();
      this.boxes.set(sessionId, map);
    }
    if (map.get(box)?.kind === "running") return false;
    map.set(box, { kind: "running" });
    return true;
  }

  /**
   * Transition running → ended(status): the box's agent finished / was
   * stopped. Returns false (nothing changes) for an unknown or already
   * ended box — the FIRST end wins (e.g. ⛔ ends a box at once; its aborted
   * query's own end report that follows is a no-op).
   */
  public endBox(sessionId: string, box: string, status: BoxEndStatus): boolean {
    const map = this.boxes.get(sessionId);
    if (map?.get(box)?.kind !== "running") return false;
    map.set(box, { kind: "ended", status });
    return true;
  }

  public isBoxRunning(sessionId: string, box: string): boolean {
    return this.boxes.get(sessionId)?.get(box)?.kind === "running";
  }

  public getBox(sessionId: string, box: string): BoxRecord | undefined {
    const life = this.boxes.get(sessionId)?.get(box);
    return life ? this.record(sessionId, box, life) : undefined;
  }

  /** Every box known to the session (running and ended). */
  public listBoxes(sessionId: string): BoxRecord[] {
    return [...(this.boxes.get(sessionId)?.entries() ?? [])].map(([box, life]) => this.record(sessionId, box, life));
  }

  /** Forget a session (delete): its trees, viewports and boxes. */
  public forgetSession(sessionId: string): void {
    this.boxes.delete(sessionId);
    for (const map of [this.trees, this.viewports]) {
      for (const k of [...map.keys()]) if (k === sessionId || k.startsWith(`${sessionId}\u0000`)) map.delete(k);
    }
  }

  private record(sessionId: string, box: string, life: BoxLifecycle): BoxRecord {
    return { name: box, revision: this.getLastGood(sessionId, box)?.revision ?? 0, ...life };
  }
}
