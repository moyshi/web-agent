/**
 * Agent Layer: file uploads (files the user sends to the agent).
 *
 * Saved in the session's workspace so the agent's Read tool opens them
 * without leaving the project:
 *   <workspace>/.claude/web-agent/uploads/<sessionDir>/<safe-file-name>
 * Names are sanitized (shared/attachments.ts) and never overwrite: a taken
 * name becomes `name-1.ext`, `name-2.ext`, … Each file is at most
 * MAX_UPLOAD_BYTES; one oversized file refuses the whole batch (413) before
 * anything is written.
 */

import fs from "fs";
import path from "path";
import { RendererError } from "@/shared/errors";
import { sanitizeFileName, uniqueFileName, uploadSizeError } from "@/shared/attachments";
import { canvasSessionDir } from "./canvas-files";

export interface SavedUpload {
  /** The saved file name (sanitized, de-duplicated). */
  name: string;
  /** Absolute path on disk — what the agent is given. */
  path: string;
  size: number;
}

/** What saveUploads needs of a browser File (FormData entry). */
export interface UploadFile {
  name: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

const UPLOAD_DIR_SEGMENTS = [".claude", "web-agent", "uploads"] as const;

/** `<workspace>/.claude/web-agent/uploads/<sessionDir>/` — one session's uploads. */
export function sessionUploadsDir(workspacePath: string, sessionId: string): string {
  return path.resolve(workspacePath, ...UPLOAD_DIR_SEGMENTS, canvasSessionDir(sessionId));
}

/** Windows and macOS file systems ignore case: `A.png` and `a.png` collide. */
const foldCase = process.platform === "win32" || process.platform === "darwin";
const key = (name: string) => (foldCase ? name.toLowerCase() : name);

/**
 * Writes `files` into the session's uploads dir and returns where each
 * landed (in order). Throws RendererError 413 when a file is too large,
 * 400 when there is no file.
 */
export async function saveUploads(
  workspacePath: string,
  sessionId: string,
  files: readonly UploadFile[]
): Promise<SavedUpload[]> {
  if (files.length === 0) throw new RendererError("No files to upload", "UPLOAD_EMPTY", 400);
  for (const f of files) {
    const tooLarge = uploadSizeError(f.name || "file", f.size);
    if (tooLarge) throw new RendererError(tooLarge, "UPLOAD_TOO_LARGE", 413);
  }

  const dir = sessionUploadsDir(workspacePath, sessionId);
  await fs.promises.mkdir(dir, { recursive: true });
  const taken = new Set((await fs.promises.readdir(dir)).map(key));

  const saved: SavedUpload[] = [];
  for (const f of files) {
    const data = Buffer.from(await f.arrayBuffer());
    const base = sanitizeFileName(f.name);
    let name = uniqueFileName(base, (n) => taken.has(key(n)));
    // "wx": never overwrite — a name taken meanwhile (another upload) moves on.
    for (;;) {
      const target = path.join(dir, name);
      if (path.dirname(target) !== dir) throw new RendererError(`Invalid file name "${f.name}"`, "UPLOAD_NAME", 400);
      try {
        await fs.promises.writeFile(target, data, { flag: "wx" });
        taken.add(key(name));
        saved.push({ name, path: target, size: data.length });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        taken.add(key(name));
        name = uniqueFileName(base, (n) => taken.has(key(n)));
      }
    }
  }
  return saved;
}
