/**
 * Live canvas iframe identity: every save is a FULL RELOAD.
 *
 * The update-in-place path (Idiomorph morph / React re-render into the
 * same root) is gone: a new tree revision — any save of main.html or a
 * sibling file — remounts the iframe from a fresh srcdoc. Small live
 * changes that should not reload the page go through the run_js canvas
 * tool instead (temporary: they live only in that page).
 *
 * Pure string in → string out: unit-testable without a DOM.
 */

/**
 * Stable identity of the slide an iframe shows: entry node, kind, session
 * and origin. It is the base of the iframe's React key.
 */
export function slideIdentity(
  node: { id: string; kind: string },
  sessionId?: string,
  serverOrigin?: string
): string {
  return `${node.kind}:${node.id}:${sessionId || "nosession"}:${serverOrigin || "pending"}`;
}

/**
 * The iframe's React key: identity + tree revision. A new revision (every
 * valid save) changes the key → React mounts a fresh iframe (full reload).
 * An invalid save re-sends the last good tree with the SAME revision, so
 * the page stays as it is.
 */
export function canvasFrameKey(identity: string, revision: number): string {
  return `${identity}#${revision}`;
}
