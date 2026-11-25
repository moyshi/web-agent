/**
 * Agent Layer: Box identity
 *
 * A canvas "box" is identified by a NAME the main agent chooses. The name
 * is also the box agent's canvas dir inside its session's namespace:
 * <workspace>/.claude/web-agent/canvas/<sessionDir>/<name>/.
 * The main agent's own canvas is the reserved box "main".
 */

export const MAIN_BOX = "main";

/** Single safe path segment: lowercase alnum start, then alnum / - / _. */
const BOX_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;

/** True for a valid NON-main box name. */
export function isValidBoxName(name: unknown): name is string {
  return typeof name === "string" && name !== MAIN_BOX && BOX_NAME_RE.test(name);
}

/**
 * Normalizes an optional `box` tool/route argument: absent/empty/"main" →
 * MAIN_BOX; a valid name → itself; anything else throws.
 */
export function normalizeBox(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "" || raw === MAIN_BOX) return MAIN_BOX;
  if (isValidBoxName(raw)) return raw;
  throw new Error(
    `Invalid box name ${JSON.stringify(raw)} — use lowercase letters, digits, "-" or "_" (max 41 chars, not "main").`
  );
}

/**
 * Extracts the box name from a canvas-box agent spawn prompt: the first
 * non-empty line must be `BOX: <name>` (case-insensitive key).
 */
export function boxFromSpawnPrompt(prompt: unknown): string | undefined {
  if (typeof prompt !== "string") return undefined;
  const first = prompt.split(/\r?\n/).find((line) => line.trim().length > 0);
  const match = first?.trim().match(/^BOX:\s*([^\s]+)\s*$/i);
  const name = match?.[1]?.toLowerCase();
  return isValidBoxName(name) ? name : undefined;
}
