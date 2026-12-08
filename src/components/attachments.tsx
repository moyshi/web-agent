"use client";

import React, { useCallback, useRef, useState } from "react";
import { FileText, Image as ImageIcon, Loader2, Paperclip, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/chrome";
import { cn } from "@/lib/utils";
import {
  type AttachedItem,
  formatBytes,
  markUploaded,
  pastedFileName,
  pendingUploads,
  uploadSizeError,
  withoutSent,
} from "@/shared/attachments";

/**
 * Files attached to a message box (paperclip, drag-and-drop, paste).
 * Sending uploads them first (POST /api/sessions/<id>/uploads) and the
 * message then carries their saved paths (`attachments`); the server adds
 * the "Attached:" block the agent reads them from.
 */

export interface UploadedFile {
  name: string;
  path: string;
  size: number;
}

/** POST the files → their saved paths, or the server's error text. */
export async function uploadFiles(
  sessionId: string,
  files: readonly File[]
): Promise<{ files: UploadedFile[] } | { error: string }> {
  const form = new FormData();
  for (const f of files) form.append("files", f, f.name);
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/uploads`, { method: "POST", body: form });
    const data = (await res.json().catch(() => ({}))) as { files?: UploadedFile[]; error?: string };
    if (!res.ok || !Array.isArray(data.files)) return { error: data.error || `Upload failed (HTTP ${res.status})` };
    return { files: data.files };
  } catch (err) {
    return { error: `Upload failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

type Attached = AttachedItem<File>;

/** Clipboard files with no name of their own (a screenshot is "image.png") get `pasted-<time>.<ext>`. */
function namePasted(file: File): File {
  if (file.name && !/^image\.\w+$/i.test(file.name)) return file;
  return new File([file], pastedFileName(file.type || "application/octet-stream"), { type: file.type });
}

export function useAttachments(sessionId: string) {
  const [items, setItems] = useState<Attached[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const nextId = useRef(0);

  const add = useCallback((list: Iterable<File> | ArrayLike<File>) => {
    const files = Array.from(list);
    if (files.length === 0) return;
    const refused: string[] = [];
    const ok: Attached[] = [];
    for (const file of files) {
      const tooLarge = uploadSizeError(file.name, file.size);
      if (tooLarge) refused.push(tooLarge);
      else ok.push({ id: nextId.current++, file });
    }
    setError(refused.length > 0 ? refused.join(" ") : null);
    if (ok.length > 0) setItems((prev) => [...prev, ...ok]);
  }, []);

  const remove = useCallback((id: number) => {
    setItems((prev) => prev.filter((a) => a.id !== id));
    setError(null);
  }, []);

  /** A send succeeded: drop the files that went with it (`ids` from upload), keep any attached since. */
  const removeSent = useCallback((ids: readonly number[]) => {
    setItems((prev) => withoutSent(prev, ids));
    setError(null);
  }, []);

  /**
   * Uploads the attached files not uploaded yet → the ids and paths of ALL
   * files attached now (what this send carries; [] when none), or null
   * after an error (shown in `error`). Uploaded paths are kept on the items,
   * so a retry after a failed send does not upload them again.
   */
  const upload = useCallback(async (): Promise<{ ids: number[]; paths: string[] } | null> => {
    const snapshot = items;
    const todo = pendingUploads(snapshot);
    const known = new Map(snapshot.map((a) => [a.id, a.path]));
    if (todo.length > 0) {
      setUploading(true);
      setError(null);
      const result = await uploadFiles(
        sessionId,
        todo.map((a) => a.file)
      );
      setUploading(false);
      if ("error" in result) {
        setError(result.error);
        return null;
      }
      if (result.files.length !== todo.length) {
        setError(`Upload failed: ${result.files.length} of ${todo.length} files saved`);
        return null;
      }
      const ids = todo.map((a) => a.id);
      const paths = result.files.map((f) => f.path);
      ids.forEach((id, i) => known.set(id, paths[i]));
      setItems((prev) => markUploaded(prev, ids, paths));
    }
    return { ids: snapshot.map((a) => a.id), paths: snapshot.map((a) => known.get(a.id) as string) };
  }, [items, sessionId]);

  /** Paste handler: clipboard files are attached; a paste with files and no text adds nothing to the box. */
  const onPaste = useCallback(
    (e: React.ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (files.length === 0) return;
      add(files.map(namePasted));
      if (!e.clipboardData.getData("text/plain")) e.preventDefault();
    },
    [add]
  );

  return { files: items, add, remove, removeSent, upload, uploading, error, setError, onPaste };
}

export type AttachmentsState = ReturnType<typeof useAttachments>;

/** Drag-and-drop onto a message box: `dragging` while files hover it. */
export function useFileDrop(onFiles: (files: File[]) => void, disabled = false) {
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  const props = {
    onDragEnter: (e: React.DragEvent) => {
      if (disabled || !hasFiles(e)) return;
      e.preventDefault();
      depth.current += 1;
      setDragging(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (disabled || !hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: React.DragEvent) => {
      if (disabled || !hasFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(false);
    },
    onDrop: (e: React.DragEvent) => {
      if (disabled || !hasFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setDragging(false);
      onFiles(Array.from(e.dataTransfer.files));
    },
  };
  return { dragging, props };
}

/** 📎 button: opens the browser's file picker (several files at once). */
export function AttachButton({
  onFiles,
  disabled,
  className,
}: {
  onFiles: (files: File[]) => void;
  disabled?: boolean;
  className?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        tabIndex={-1}
        onChange={(e) => {
          onFiles(Array.from(e.currentTarget.files ?? []));
          e.currentTarget.value = ""; // the same file can be picked again
        }}
      />
      <Hint label="Attach files (or drop / paste them here)">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={disabled}
          aria-label="Attach files"
          onClick={(e) => {
            e.stopPropagation();
            inputRef.current?.click();
          }}
          className={cn("size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground", className)}
        >
          <Paperclip className="size-4" />
        </Button>
      </Hint>
    </>
  );
}

/** The attached files as removable chips (name + size, ×); a spinner on each while uploading. */
export function AttachmentChips({
  files,
  uploading,
  onRemove,
}: {
  files: AttachmentsState["files"];
  uploading: boolean;
  onRemove: (id: number) => void;
}) {
  if (files.length === 0) return null;
  return (
    <ul aria-label="Attached files" className="flex flex-wrap gap-1.5 px-1 pb-1.5">
      {files.map(({ id, file }) => {
        const Icon = uploading ? Loader2 : file.type.startsWith("image/") ? ImageIcon : FileText;
        return (
          <li
            key={id}
            title={file.name}
            className="flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border bg-muted/60 py-1 pl-2 pr-1 text-[11px]"
          >
            <Icon className={cn("size-3.5 shrink-0 text-muted-foreground", uploading && "animate-spin")} />
            <span className="min-w-0 max-w-40 truncate text-foreground/90">{file.name}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{formatBytes(file.size)}</span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRemove(id);
              }}
              disabled={uploading}
              aria-label={`Remove ${file.name}`}
              className="grid size-4 shrink-0 place-items-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-40"
            >
              <X className="size-3" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
