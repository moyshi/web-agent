"use client";

import * as React from "react";
import { FileText, Image as ImageIcon, Paperclip, X } from "lucide-react";

import { cn } from "@/lib/utils";
import { formatBytes, pastedFileName, uploadSizeError } from "@/shared/attachments";
import { Button } from "./button";

type AttachProps = {
  /** Form field name the files submit under (default "files"). */
  name?: string;
  /** Several files (default true); false keeps only the last one. */
  multiple?: boolean;
  /** The file input's accept (e.g. "image/*,.pdf"). */
  accept?: string;
  className?: string;
};

/** Clipboard files with no name of their own (a screenshot is "image.png") get `pasted-<time>.<ext>`. */
function namePasted(file: File): File {
  if (file.name && !/^image\.\w+$/i.test(file.name)) return file;
  return new File([file], pastedFileName(file.type || "application/octet-stream"), { type: file.type });
}

function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

/**
 * Files for a canvas form: a paperclip Button around a hidden
 * `<input type="file" name>` that the form submits. Files can also be
 * pasted into, or dropped onto, the closest <form>; chosen files show as
 * removable chips above the button. submitForm() uploads them and the
 * agent receives their saved paths. Stable hooks: .attach / .attach-chip.
 */
function Attach({ name = "files", multiple = true, accept, className }: AttachProps) {
  const inputRef = React.useRef<HTMLInputElement>(null);
  const rootRef = React.useRef<HTMLSpanElement>(null);
  const [files, setFiles] = React.useState<File[]>([]);
  const [error, setError] = React.useState<string | null>(null);

  const add = React.useCallback(
    (list: Iterable<File> | ArrayLike<File>) => {
      const refused: string[] = [];
      const ok: File[] = [];
      for (const f of Array.from(list)) {
        const tooLarge = uploadSizeError(f.name, f.size);
        if (tooLarge) refused.push(tooLarge);
        else ok.push(f);
      }
      setError(refused.length ? refused.join(" ") : null);
      if (ok.length) setFiles((prev) => (multiple ? [...prev, ...ok] : ok.slice(-1)));
    },
    [multiple]
  );

  // The hidden input carries exactly the chips' files (that is what the form submits).
  React.useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    try {
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(f);
      input.files = dt.files;
    } catch {
      /* no DataTransfer constructor: the picker's own selection stays */
    }
  }, [files]);

  // Paste + drag-and-drop on the closest form (else on the button itself);
  // cleared once submitForm has sent the files.
  React.useEffect(() => {
    const target: HTMLElement | null = rootRef.current?.closest("form") ?? rootRef.current;
    if (!target) return;
    const onPaste = (e: ClipboardEvent) => {
      const list = Array.from(e.clipboardData?.files ?? []);
      if (list.length === 0) return;
      add(list.map(namePasted));
      if (!e.clipboardData?.getData("text/plain")) e.preventDefault();
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      target.style.outline = "2px dashed var(--ring, currentColor)";
    };
    const onDragLeave = (e: DragEvent) => {
      if (!target.contains(e.relatedTarget as Node | null)) target.style.outline = "";
    };
    const onDrop = (e: DragEvent) => {
      target.style.outline = "";
      if (!hasFiles(e)) return;
      e.preventDefault();
      add(Array.from(e.dataTransfer?.files ?? []));
    };
    const onSent = () => {
      setFiles([]);
      setError(null);
    };
    target.addEventListener("paste", onPaste);
    target.addEventListener("dragover", onDragOver);
    target.addEventListener("dragleave", onDragLeave);
    target.addEventListener("drop", onDrop);
    target.addEventListener("reset", onSent);
    target.addEventListener("canvas:files-sent", onSent);
    return () => {
      target.removeEventListener("paste", onPaste);
      target.removeEventListener("dragover", onDragOver);
      target.removeEventListener("dragleave", onDragLeave);
      target.removeEventListener("drop", onDrop);
      target.removeEventListener("reset", onSent);
      target.removeEventListener("canvas:files-sent", onSent);
    };
  }, [add]);

  return (
    <span ref={rootRef} data-slot="attach" className={cn("attach relative inline-flex shrink-0", className)}>
      <input
        ref={inputRef}
        type="file"
        name={name}
        multiple={multiple}
        accept={accept}
        hidden
        tabIndex={-1}
        onChange={(e) => {
          // The browser replaced the input's files with the new pick: merge it into the chips.
          const picked = Array.from(e.currentTarget.files ?? []);
          const fresh = picked.filter((f) => !files.includes(f));
          if (fresh.length) add(fresh);
          else setFiles((prev) => [...prev]); // re-sync the input
        }}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Attach files"
        title="Attach files (or drop / paste them here)"
        onClick={() => inputRef.current?.click()}
        className="relative text-muted-foreground hover:text-foreground"
      >
        <Paperclip className="size-4" />
        {files.length > 0 && (
          <span className="absolute -top-0.5 -right-0.5 grid size-4 place-items-center rounded-full bg-primary text-[10px] font-medium text-primary-foreground tabular-nums">
            {files.length}
          </span>
        )}
      </Button>
      {(files.length > 0 || error) && (
        <span className="absolute right-0 bottom-full z-10 mb-1.5 flex w-max max-w-[min(28rem,80vw)] flex-col items-end gap-1">
          {error && (
            <span role="alert" className="rounded-md border border-destructive/40 bg-card px-2 py-1 text-xs text-destructive">
              {error}
            </span>
          )}
          {files.length > 0 && (
            <ul aria-label="Attached files" className="flex flex-wrap justify-end gap-1.5">
              {files.map((file, i) => {
                const Icon = file.type.startsWith("image/") ? ImageIcon : FileText;
                return (
                  <li
                    key={`${i}:${file.name}:${file.size}`}
                    title={file.name}
                    data-slot="attach-chip"
                    className="attach-chip flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border bg-card py-1 pr-1 pl-2 text-[11px] shadow-sm"
                  >
                    <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="max-w-40 min-w-0 truncate text-foreground/90">{file.name}</span>
                    <span className="shrink-0 text-muted-foreground tabular-nums">{formatBytes(file.size)}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${file.name}`}
                      onClick={() => {
                        setFiles((prev) => prev.filter((_, j) => j !== i));
                        setError(null);
                      }}
                      className="grid size-4 shrink-0 cursor-pointer place-items-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </span>
      )}
    </span>
  );
}

export { Attach, type AttachProps };
