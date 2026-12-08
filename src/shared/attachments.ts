/**
 * File attachments — the pure pieces shared by the upload route, the
 * engine and the message boxes (no fs, safe in client bundles).
 *
 * The agent gets paths, not content: a message with files ends with an
 * "Attached:" block listing each saved file's absolute path, and the agent
 * opens them with its Read tool.
 */

/** Largest file the upload route accepts (per file). */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/**
 * Largest upload request body (all files of one send together + multipart
 * overhead). The route refuses a larger Content-Length before reading the
 * body: request.formData() buffers it all in memory.
 */
export const MAX_UPLOAD_REQUEST_BYTES = 20 * MAX_UPLOAD_BYTES;

/** Longest file name kept (extension included). */
const MAX_NAME_LENGTH = 120;

/** Names Windows reserves for devices, with or without an extension. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** Human size: 512 B, 3.4 KB, 12.0 MB. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The refusal for a file over MAX_UPLOAD_BYTES, else null. */
export function uploadSizeError(name: string, size: number): string | null {
  if (size <= MAX_UPLOAD_BYTES) return null;
  return `"${name}" is ${formatBytes(size)}; the limit is ${formatBytes(MAX_UPLOAD_BYTES)} per file.`;
}

/** Splits `name.ext` → ["name", ".ext"] (a leading dot is part of the stem). */
export function splitExtension(name: string): [string, string] {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return [name, ""];
  return [name.slice(0, dot), name.slice(dot)];
}

/**
 * One safe file name segment from whatever the browser sent: the last path
 * part only (no traversal), no control characters or characters Windows
 * refuses, no leading/trailing dots or spaces, no device names, at most
 * MAX_NAME_LENGTH characters (the extension is kept). Empty → "file".
 */
export function sanitizeFileName(raw: string): string {
  const base = String(raw ?? "").split(/[\\/]/).pop() ?? "";
  let name = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (!name) return "file";
  if (WINDOWS_RESERVED.test(splitExtension(name)[0])) name = `_${name}`;
  if (name.length > MAX_NAME_LENGTH) {
    const [stem, ext] = splitExtension(name);
    const keepExt = ext.length < 20 ? ext : "";
    name = stem.slice(0, MAX_NAME_LENGTH - keepExt.length).trimEnd() + keepExt;
  }
  return name;
}

/**
 * `name` if `taken(name)` is false, else `stem-1.ext`, `stem-2.ext`, …
 * (the first free one). Callers compare case-insensitively on Windows/macOS.
 */
export function uniqueFileName(name: string, taken: (candidate: string) => boolean): string {
  if (!taken(name)) return name;
  const [stem, ext] = splitExtension(name);
  for (let i = 1; ; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!taken(candidate)) return candidate;
  }
}

/** `pasted-20261203-142501.png` — a name for a clipboard image (no name of its own). */
export function pastedFileName(type: string, now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(
    now.getMinutes()
  )}${pad(now.getSeconds())}`;
  const sub = (type.split("/")[1] ?? "").split(/[+;]/)[0].toLowerCase();
  const ext = sub === "jpeg" ? "jpg" : /^[a-z0-9]{1,8}$/.test(sub) ? sub : "bin";
  return `pasted-${stamp}.${ext}`;
}

/** The "Attached:" block (one `- <path>` line per file), or "" for none. */
export function formatAttachedBlock(paths: readonly string[]): string {
  if (paths.length === 0) return "";
  return `Attached:\n${paths.map((p) => `- ${p}`).join("\n")}`;
}

/**
 * The user message for `text` + attached files: the text, a blank line,
 * then the "Attached:" block. Files only → the block alone.
 */
export function withAttachments(text: string, paths: readonly string[]): string {
  const body = text.trim();
  const block = formatAttachedBlock(paths);
  if (!block) return body;
  return body ? `${body}\n\n${block}` : block;
}

/**
 * A message box's attached file: `path` once it was uploaded, so a send
 * that failed AFTER the upload re-sends the same saved file instead of
 * uploading it again (as `name-1.ext`).
 */
export interface AttachedItem<F = unknown> {
  id: number;
  file: F;
  path?: string;
}

/** The items a send uploads first: those not uploaded yet. */
export function pendingUploads<T extends AttachedItem>(items: readonly T[]): T[] {
  return items.filter((a) => a.path === undefined);
}

/** `items` with `paths[i]` stored on the item with `ids[i]` (items added since are untouched). */
export function markUploaded<T extends AttachedItem>(items: readonly T[], ids: readonly number[], paths: readonly string[]): T[] {
  const byId = new Map(ids.map((id, i) => [id, paths[i]]));
  return items.map((a) => (byId.has(a.id) ? { ...a, path: byId.get(a.id) } : a));
}

/** After a successful send only the files that went with it leave the box (a file attached meanwhile stays). */
export function withoutSent<T extends AttachedItem>(items: readonly T[], sentIds: readonly number[]): T[] {
  const sent = new Set(sentIds);
  return items.filter((a) => !sent.has(a.id));
}

/** After a successful send the box is cleared only if its text is still what was sent (typing meanwhile stays). */
export function textAfterSend(current: string, sent: string): string {
  return current === sent ? "" : current;
}

/**
 * Validates an untrusted `attachments` body field: absent → [], else an
 * array of non-empty strings (absolute paths from the upload route).
 * Returns an error text for anything else.
 */
export function readAttachmentPaths(value: unknown): string[] | { error: string } {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((p) => typeof p !== "string" || !p.trim())) {
    return { error: "attachments must be an array of file paths" };
  }
  return value.map((p: string) => p.trim());
}
