/**
 * Terminal boxes: reads a background shell's output file from a byte offset.
 *
 * The file path normally comes from the shell's tool result (ShellOutputs).
 * After a server restart that is gone, so the file is looked up where
 * Claude Code keeps task outputs: <tmp>/claude/<project hash>/<session>/tasks/<id>.output
 * (<tmp> = CLAUDE_CODE_TMPDIR or the OS temp dir).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isValidShellTaskId } from "./shell-outputs";

/** Most bytes sent per read; the box asks again right away for the rest. */
export const SHELL_CHUNK_BYTES = 256 * 1024;

export function findShellOutputFile(sessionId: string, taskId: string): string | undefined {
  if (!isValidShellTaskId(taskId) || !/^[A-Za-z0-9-]+$/.test(sessionId)) return undefined;
  const roots = [process.env.CLAUDE_CODE_TMPDIR, os.tmpdir()].filter((r): r is string => !!r);
  for (const root of roots) {
    const base = path.join(root, "claude");
    let projects: string[];
    try {
      projects = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const project of projects) {
      const file = path.join(base, project, sessionId, "tasks", `${taskId}.output`);
      if (fs.existsSync(file)) return file;
    }
  }
  return undefined;
}

export interface ShellChunk {
  /** Bytes from `from`, base64 (UTF-8 may be cut mid-character; the terminal joins it). */
  data: string;
  /** Offset to ask from next time. */
  next: number;
  /** File size now. */
  size: number;
}

/** Reads up to SHELL_CHUNK_BYTES from `from`. A file that shrank restarts at 0. */
export async function readShellChunk(file: string, from: number): Promise<ShellChunk> {
  const handle = await fs.promises.open(file, "r");
  try {
    const { size } = await handle.stat();
    const start = from > size ? 0 : Math.max(0, from);
    const length = Math.min(SHELL_CHUNK_BYTES, size - start);
    if (length <= 0) return { data: "", next: start, size };
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, start);
    return { data: buf.subarray(0, bytesRead).toString("base64"), next: start + bytesRead, size };
  } finally {
    await handle.close();
  }
}
