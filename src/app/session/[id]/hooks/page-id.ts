"use client";

/**
 * This browser page's id (one live page per session — agent/live-page.ts).
 * Sent with the SSE connect and every submit / decision / run_js reply, so
 * the server can tell the live page from the others.
 *
 * A reload (F5) is the same page, a new or DUPLICATED tab is a new one.
 * The id sits in sessionStorage only while the page is unloading: it is
 * read and removed on load, and written back on `pagehide`. A reload reads
 * it back; "Duplicate tab" copies sessionStorage while the page is open,
 * when the id is not there, so the copy gets a fresh id.
 */
const KEY = "web-agent.pageId";
let cached: string | undefined;

function storage(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined; // storage blocked: an id per page load
  }
}

function take(): string | undefined {
  const s = storage();
  if (!s) return undefined;
  try {
    const id = s.getItem(KEY) ?? undefined;
    s.removeItem(KEY);
    return id;
  } catch {
    return undefined;
  }
}

function put(id: string): void {
  try {
    storage()?.setItem(KEY, id);
  } catch {
    // ignore
  }
}

function newId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export function pageId(): string {
  if (cached) return cached;
  const id = take() ?? newId();
  cached = id;
  // Leaving (reload, navigation, bfcache): leave the id for the next load.
  window.addEventListener("pagehide", () => put(id));
  // Back from bfcache: the page is open again, so hide the id from copies.
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) take();
  });
  return id;
}

/** Tests only: forget the in-memory id. */
export function resetPageIdForTests(): void {
  cached = undefined;
}
