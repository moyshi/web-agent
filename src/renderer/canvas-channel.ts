/**
 * Parent → canvas iframe message channel with a ready handshake (D12).
 *
 * The iframe runtime posts {type:"canvas.ready"} once its listeners are
 * installed. Until then every message is buffered; markReady() flushes
 * the buffer in order. reset(revision) is called whenever the iframe is
 * (re)mounted — every save is a full reload — with the tree revision the
 * new document renders: the buffer for the old document is dropped (the
 * fresh srcdoc already holds the latest slide) and everything posted after
 * it waits for the NEW document's canvas.ready — nothing is lost mid-reload.
 *
 * whenReady(minRevision) resolves once the CURRENT document renders at
 * least that revision AND said canvas.ready: run_js uses it so code sent
 * right after a save runs in the newest page generation, never the old one.
 *
 * `box.state` messages carry the full box list, so only the latest one is
 * kept while buffering.
 */

export interface CanvasChannel {
  post(message: unknown): void;
  markReady(): void;
  /** The iframe (re)mounted with a document for tree `revision`. */
  reset(revision?: number): void;
  isReady(): boolean;
  /** Tree revision of the current document (last reset). */
  revision(): number;
  /**
   * Resolves when the current document is ready and renders revision ≥
   * `minRevision`; rejects with "timed out" after `timeoutMs`.
   */
  whenReady(minRevision: number, timeoutMs: number): Promise<void>;
}

/** Hard cap for a frame that never becomes ready (oldest dropped). */
export const CANVAS_CHANNEL_BUFFER_LIMIT = 500;

function coalesceKey(message: unknown): string | null {
  if (!message || typeof message !== "object") return null;
  const m = message as { type?: unknown; box?: unknown };
  if (m.type === "box.state") return "box.state";
  return null;
}

interface ReadyWaiter {
  minRevision: number;
  resolve: () => void;
}

export class CanvasMessageQueue implements CanvasChannel {
  private ready = false;
  private rev = 0;
  private buffer: unknown[] = [];
  private waiters: ReadyWaiter[] = [];

  constructor(private readonly send: (message: unknown) => void) {}

  post(message: unknown): void {
    if (this.ready) {
      this.send(message);
      return;
    }
    const key = coalesceKey(message);
    if (key) this.buffer = this.buffer.filter((m) => coalesceKey(m) !== key);
    this.buffer.push(message);
    if (this.buffer.length > CANVAS_CHANNEL_BUFFER_LIMIT) {
      this.buffer.splice(0, this.buffer.length - CANVAS_CHANNEL_BUFFER_LIMIT);
    }
  }

  markReady(): void {
    this.ready = true;
    const pending = this.buffer;
    this.buffer = [];
    for (const m of pending) this.send(m);
    this.flushWaiters();
  }

  reset(revision?: number): void {
    this.ready = false;
    this.buffer = [];
    if (typeof revision === "number" && Number.isFinite(revision)) this.rev = revision;
  }

  isReady(): boolean {
    return this.ready;
  }

  revision(): number {
    return this.rev;
  }

  whenReady(minRevision: number, timeoutMs: number): Promise<void> {
    if (this.ready && this.rev >= minRevision) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiter: ReadyWaiter = {
        minRevision,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error("timed out"));
      }, Math.max(0, timeoutMs));
      this.waiters.push(waiter);
    });
  }

  /** Buffered messages (tests / diagnostics). */
  pending(): readonly unknown[] {
    return this.buffer;
  }

  private flushWaiters(): void {
    const due = this.waiters.filter((w) => this.rev >= w.minRevision);
    if (due.length === 0) return;
    this.waiters = this.waiters.filter((w) => !due.includes(w));
    for (const w of due) w.resolve();
  }
}
