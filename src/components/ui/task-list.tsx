"use client";

import * as React from "react";
import { Check, Circle, Loader2 } from "lucide-react";

import { cn } from "@/lib/utils";

/** One item of the agent's task list (canvas state key "tasks", host-owned). */
export interface TaskListItem {
  id?: string;
  content: string;
  status: "pending" | "in_progress" | "completed";
  activeForm?: string;
}

interface CanvasStateApi {
  state?: Record<string, unknown>;
  subscribe?: (fn: () => void) => () => void;
}

function canvasApi(): CanvasStateApi | undefined {
  return typeof window === "undefined" ? undefined : (window as unknown as { canvas?: CanvasStateApi }).canvas;
}

const noop = () => {};

/** One key of the canvas state (live); undefined outside a canvas page. */
function useCanvasKey(key: string): unknown {
  const subscribe = React.useCallback((fn: () => void) => canvasApi()?.subscribe?.(fn) ?? noop, []);
  return React.useSyncExternalStore(
    subscribe,
    () => canvasApi()?.state?.[key],
    () => undefined
  );
}

const EMPTY: TaskListItem[] = [];

function StatusIcon({ status }: { status: TaskListItem["status"] }) {
  if (status === "completed") {
    return (
      <Check
        data-slot="task-icon"
        className="task-icon mt-0.5 size-4 shrink-0"
        style={{ color: "var(--support-soft, var(--success, oklch(0.78 0.13 158)))" }}
        aria-label="done"
      />
    );
  }
  if (status === "in_progress") {
    return (
      <Loader2
        data-slot="task-icon"
        className="task-icon mt-0.5 size-4 shrink-0 animate-spin motion-reduce:animate-none"
        style={{ color: "var(--primary-soft, var(--primary))" }}
        aria-label="in progress"
      />
    );
  }
  return (
    <Circle
      data-slot="task-icon"
      className="task-icon mt-0.5 size-4 shrink-0 text-muted-foreground"
      aria-label="pending"
    />
  );
}

type TaskListProps = Omit<React.ComponentProps<"ol">, "children"> & {
  /** The list to show; default = the agent's live task list (canvas state "tasks"). */
  tasks?: TaskListItem[];
  /** Task id / content → short line under it; default = canvas state "taskNotes". */
  notes?: Record<string, string>;
  /** Shown when the list is empty (default: nothing). */
  empty?: React.ReactNode;
  /** Class of every row. */
  itemClassName?: string;
};

/**
 * The agent's task list: done = check, current = spinner + its activeForm,
 * next = muted circle, with an optional note under a task. Stable hooks for
 * themes: .task-list / .task-item[data-status] / .task-icon / .task-text / .task-note.
 */
function TaskList({ tasks, notes, empty = null, className, itemClassName, ...props }: TaskListProps) {
  const liveTasks = useCanvasKey("tasks");
  const liveNotes = useCanvasKey("taskNotes");
  const list = tasks ?? (Array.isArray(liveTasks) ? (liveTasks as TaskListItem[]) : EMPTY);
  const noteMap =
    notes ??
    (liveNotes && typeof liveNotes === "object" && !Array.isArray(liveNotes)
      ? (liveNotes as Record<string, unknown>)
      : undefined);
  if (list.length === 0) return <>{empty}</>;
  return (
    <ol data-slot="task-list" className={cn("task-list flex flex-col gap-2", className)} {...props}>
      {list.map((t, i) => {
        const raw = noteMap ? (t.id !== undefined ? noteMap[t.id] : undefined) ?? noteMap[t.content] : undefined;
        const note = typeof raw === "string" && raw ? raw : undefined;
        const text = t.status === "in_progress" && t.activeForm ? t.activeForm : t.content;
        return (
          <li
            key={t.id ?? `${i}:${t.content}`}
            data-slot="task-item"
            data-status={t.status}
            className={cn("task-item flex items-start gap-3 rounded-lg border bg-card px-4 py-3", itemClassName)}
          >
            <StatusIcon status={t.status} />
            <div className="min-w-0">
              <p
                data-slot="task-text"
                className={cn(
                  "task-text text-sm leading-5",
                  t.status === "in_progress" ? "font-medium text-foreground" : t.status === "completed" ? "text-muted-foreground" : "text-foreground/80"
                )}
              >
                {text}
              </p>
              {note && (
                <p data-slot="task-note" className="task-note mt-0.5 text-sm text-muted-foreground">
                  {note}
                </p>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export { TaskList };
