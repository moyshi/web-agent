"use client";

/**
 * Session history sidebar — one component for the start page
 * and the session page.
 *
 * Data: the app-wide stream /api/sessions/sidebar/stream only — its first
 * event is the whole list (from the server's in-memory session index,
 * only web-agent sessions), then live changes; every reconnect sends a
 * fresh snapshot, so nothing is missed. Prefs (open, width,
 * don't-ask-again) live in the app's prefs file via /api/prefs.
 */

import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  ChevronRight,
  Ellipsis,
  FolderPlus,
  GitFork,
  History,
  Loader2,
  PanelLeftClose,
  Pencil,
  Plus,
  Search,
  SearchX,
  X,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { Hint, PanelHeader, StatusDot } from "@/components/chrome";
import {
  GROUP_PAGE_SIZE,
  INITIAL_SIDEBAR_LIST,
  NO_OVERLAY,
  createSingleFlight,
  folderKey,
  groupSessions,
  isSidebarToggleKey,
  mergeLoadedPrefs,
  sidebarListReducer,
  timeAgo,
  type SessionListStreamEvent,
  type SidebarOverlay,
} from "@/lib/session-sidebar";
import type { SidebarPrefs } from "@/agent/app-prefs";

const MIN_WIDTH = 180;
const MAX_WIDTH = 520;

async function readJson(res: Response): Promise<Record<string, any>> {
  return (await res.json().catch(() => ({}))) as Record<string, any>;
}

/**
 * Sidebar open / width / don't-ask prefs + Ctrl+B. Owned by the page so the
 * header's toggle button and the sidebar share one state.
 */
export function useSessionSidebar() {
  const [prefs, setPrefs] = useState<SidebarPrefs>({ open: true, width: 260, skipLeaveConfirm: false });
  const [prefsError, setPrefsError] = useState<string | null>(null);
  /** Keys the user changed in this page — a late prefs fetch never undoes them. */
  const touched = useRef(new Set<keyof SidebarPrefs>());

  useEffect(() => {
    void fetch("/api/prefs")
      .then(async (res) => {
        const data = await readJson(res);
        if (!res.ok) throw new Error(data.error || `Prefs failed (HTTP ${res.status})`);
        if (data.sidebar) setPrefs((local) => mergeLoadedPrefs(data.sidebar as SidebarPrefs, local, touched.current));
      })
      .catch((err) => setPrefsError(err instanceof Error ? err.message : String(err)));
  }, []);

  const savePrefs = useCallback(async (patch: Partial<SidebarPrefs>) => {
    for (const k of Object.keys(patch) as Array<keyof SidebarPrefs>) touched.current.add(k);
    setPrefs((p) => ({ ...p, ...patch }));
    try {
      const res = await fetch("/api/prefs", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sidebar: patch }),
      });
      const data = await readJson(res);
      if (!res.ok) throw new Error(data.error || `Saving sidebar prefs failed (HTTP ${res.status})`);
    } catch (err) {
      setPrefsError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const toggle = useCallback(() => {
    void savePrefs({ open: !prefs.open });
  }, [savePrefs, prefs.open]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isSidebarToggleKey(e)) return;
      e.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle]);

  return { prefs, savePrefs, toggle, open: prefs.open, prefsError, clearPrefsError: () => setPrefsError(null) };
}

export type SessionSidebarState = ReturnType<typeof useSessionSidebar>;

export interface SessionSidebarProps {
  /** From useSessionSidebar() in the page (shared with the header toggle). */
  ui: SessionSidebarState;
  /** The session the page shows (highlighted; "New session" until its first message). */
  currentSessionId?: string;
  /** Current folder group (the session's folder). */
  currentFolder?: string;
  /** The current session is working → ask before leaving it. */
  currentWorking?: boolean;
}

export function SessionSidebar({ ui, currentSessionId, currentFolder, currentWorking }: SessionSidebarProps) {
  const router = useRouter();
  const { prefs, savePrefs } = ui;
  const [list, dispatchList] = useReducer(sidebarListReducer, INITIAL_SIDEBAR_LIST);
  const { rows } = list;
  // On a session page the list can arrive before the session's folder:
  // keep the skeleton until both are known, so the current folder's group
  // does not flash collapsed and then open.
  const loaded = list.loaded && (!currentSessionId || Boolean(currentFolder));
  /** Errors of the sidebar's own actions (rename, new session, …). */
  const [actionError, setError] = useState<string | null>(null);
  const error = actionError ?? list.error ?? ui.prefsError;
  const [filter, setFilter] = useState("");
  const [width, setWidth] = useState(prefs.width);
  useEffect(() => setWidth(prefs.width), [prefs.width]);
  /** folderKey → expanded (user toggles; default = current folder only). */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [limits, setLimits] = useState<Record<string, number>>({});
  const [hovered, setHovered] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<SidebarOverlay>(NO_OVERLAY);
  const closeOverlay = () => setOverlay(NO_OVERLAY);
  const menuFor = overlay.kind === "menu" ? overlay.sessionId : null;
  const renaming = overlay.kind === "rename" ? overlay : null;
  const confirm = overlay.kind === "confirm" ? overlay : null;
  /** One create (new session / fork / folder pick) at a time. */
  const [flight] = useState(createSingleFlight);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // ------------------------------------------------------------- data

  useEffect(() => {
    // The stream is the only data source: first the whole list (snapshot),
    // then live changes; every reconnect sends a fresh snapshot.
    const es = new EventSource("/api/sessions/sidebar/stream");
    es.addEventListener("list", (e) => {
      try {
        const event = JSON.parse((e as MessageEvent).data) as SessionListStreamEvent;
        dispatchList({ type: "stream", event });
      } catch {
        // malformed frame — the next reconnect sends a fresh snapshot
      }
    });
    return () => es.close();
  }, []);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const groups = useMemo(
    () => groupSessions(rows, { currentFolder, currentSessionId, filter, now }),
    [rows, currentFolder, currentSessionId, filter, now]
  );

  // -------------------------------------------------------- navigation

  /** Leaves the page; asks first when the current session is working (it keeps running). */
  const leave = useCallback(
    (go: () => void) => {
      if (currentWorking && !prefs.skipLeaveConfirm) setOverlay({ kind: "confirm", go, dontAsk: false });
      else go();
    },
    [currentWorking, prefs.skipLeaveConfirm]
  );

  const openSession = (id: string) => {
    if (id === currentSessionId) return;
    leave(() => router.push(`/session/${id}`));
  };

  /** Runs one create action; a second one while it runs is refused (double click). */
  const create = <R,>(fn: () => Promise<R>): Promise<R> | undefined =>
    flight.run(async () => {
      setBusy(true);
      try {
        return await fn();
      } finally {
        setBusy(false);
      }
    });

  const newSessionIn = (folder: string) => {
    if (flight.running) return;
    leave(() => {
      void create(async () => {
        try {
          // No model/effort keys → the server uses the remembered pick.
          const res = await fetch("/api/sessions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "new", workspacePath: folder }),
          });
          const data = await readJson(res);
          if (!res.ok || !data.session?.sessionId) throw new Error(data.error || "Failed to start a session");
          router.push(`/session/${data.session.sessionId}`);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    });
  };

  const newFolder = async () => {
    const picked = create(async () => {
      try {
        const res = await fetch("/api/system/pick-folder", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ startPath: currentFolder || "" }),
        });
        const data = await readJson(res);
        if (!res.ok) throw new Error(data.error || "Folder picker failed");
        return data.folder as string | undefined;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return undefined;
      }
    });
    const folder = await picked;
    if (folder) newSessionIn(folder);
  };

  const fork = (id: string) => {
    closeOverlay();
    if (flight.running) return;
    leave(() => {
      void create(async () => {
        try {
          const res = await fetch(`/api/sessions/${encodeURIComponent(id)}/fork`, { method: "POST" });
          const data = await readJson(res);
          if (!res.ok || !data.sessionId) throw new Error(data.error || "Fork failed");
          router.push(`/session/${data.sessionId}`);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    });
  };

  const submitRename = async () => {
    if (!renaming) return;
    const { sessionId: id, value } = renaming;
    const title = value.trim();
    closeOverlay();
    if (!title) return;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(id)}/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      const data = await readJson(res);
      if (!res.ok) throw new Error(data.error || "Rename failed");
      // The live stream pushes the renamed row; show it right away too.
      dispatchList({ type: "localRename", sessionId: id, title });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // ------------------------------------------------------------ resize

  const dragRef = useRef<{ startX: number; startW: number } | null>(null);
  const onResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    dragRef.current = { startX: e.clientX, startW: width };
    let latest = width;
    const onMove = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      latest = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, dragRef.current.startW + ev.clientX - dragRef.current.startX));
      setWidth(latest);
    };
    const onUp = () => {
      dragRef.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      void savePrefs({ width: latest });
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // ------------------------------------------------------------ render

  const confirmDialog = (
    <Dialog open={!!confirm} onOpenChange={(o) => !o && closeOverlay()}>
      <DialogContent aria-label="Leave working session" showCloseButton={false} className="max-w-sm gap-5">
        <DialogHeader>
          <DialogTitle className="text-base">This session is still working</DialogTitle>
          <DialogDescription>It keeps running in the background. Open the other one?</DialogDescription>
        </DialogHeader>
        <Label className="flex cursor-pointer items-center gap-2 text-[13px] font-normal text-muted-foreground">
          <Checkbox
            checked={confirm?.dontAsk ?? false}
            onCheckedChange={(v) => confirm && setOverlay({ ...confirm, dontAsk: v === true })}
          />
          Don&apos;t ask again
        </Label>
        <DialogFooter>
          <Button variant="outline" onClick={closeOverlay}>
            Stay
          </Button>
          <Button
            autoFocus
            onClick={() => {
              if (!confirm) return;
              if (confirm.dontAsk) void savePrefs({ skipLeaveConfirm: true });
              const go = confirm.go;
              closeOverlay();
              go();
            }}
          >
            Open
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  // Closed = gone (reopen from the header button or Ctrl+B).
  if (!prefs.open) return null;

  const filtering = filter.trim().length > 0;

  return (
    <aside
      className="relative flex h-full min-h-0 shrink-0 flex-col border-r bg-card/40 animate-in fade-in-0 slide-in-from-left-4 duration-200"
      style={{ width }}
      aria-label="Sessions"
    >
      {/* Title bar: same look as the Activity panel's. */}
      <PanelHeader icon={History} title="Sessions">
        <Hint label="Hide sessions" shortcut="Ctrl B">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={ui.toggle}
            aria-label="Hide sessions"
            className="size-7 text-muted-foreground hover:text-foreground"
          >
            <PanelLeftClose className="size-4" />
          </Button>
        </Hint>
      </PanelHeader>

      <div className="shrink-0 px-2.5 pb-2 pt-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter sessions…"
            aria-label="Filter sessions"
            className="h-8 pl-8 text-[13px] md:text-[13px]"
          />
        </div>
      </div>

      {error && (
        <Alert variant="destructive" className="mx-2.5 mb-2 w-auto py-2 pr-8 text-xs">
          <AlertCircle />
          <AlertDescription className="break-words text-xs">{error}</AlertDescription>
          <button
            className="absolute right-1.5 top-1.5 grid size-6 place-items-center rounded text-red-300 outline-none hover:bg-red-500/15 focus-visible:ring-[3px] focus-visible:ring-ring/50"
            onClick={() => {
              setError(null);
              dispatchList({ type: "dismissError" });
              ui.clearPrefsError();
            }}
            aria-label="Dismiss"
          >
            <X className="size-3.5" />
          </button>
        </Alert>
      )}

      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {!loaded && (
          <div className="space-y-1 px-1 pt-1" aria-label="Loading sessions" role="status">
            <Skeleton className="mb-2 h-3.5 w-24" />
            {[78, 62, 85, 54, 70].map((w, i) => (
              <div key={i} className="flex h-8 items-center gap-2 px-1.5">
                <Skeleton className="h-3.5" style={{ width: `${w}%` }} />
                <Skeleton className="ml-auto h-3 w-6" />
              </div>
            ))}
          </div>
        )}
        {loaded && groups.length === 0 && (
          <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
            <div className="grid size-9 place-items-center rounded-full border bg-muted/50 text-muted-foreground">
              {filtering ? <SearchX className="size-4" /> : <History className="size-4" />}
            </div>
            <div className="text-[13px] font-medium">{filtering ? "No sessions match." : "No sessions yet."}</div>
            <div className="text-xs text-muted-foreground">
              {filtering ? "Try another word from the title." : "Sessions you start show up here."}
            </div>
          </div>
        )}
        {groups.map((g) => {
          const key = folderKey(g.folder);
          const isOpen = filtering || (expanded[key] ?? g.isCurrent);
          const limit = limits[key] ?? GROUP_PAGE_SIZE;
          const shown = g.sessions.slice(0, limit);
          return (
            <div key={key} className="mb-1">
              <div className="group/folder flex h-8 items-center gap-0.5 pl-1 pr-0.5" title={g.folder}>
                <button
                  className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  onClick={() => setExpanded((x) => ({ ...x, [key]: !isOpen }))}
                  aria-expanded={isOpen}
                >
                  <ChevronRight
                    className={cn("size-3.5 shrink-0 transition-transform duration-150", isOpen && "rotate-90")}
                  />
                  <span className="truncate">{g.name}</span>
                  {!isOpen && (
                    <span className="rounded bg-muted px-1 text-[10px] font-medium tabular-nums tracking-normal text-muted-foreground">
                      {g.sessions.length}
                    </span>
                  )}
                </button>
                <Hint label={`New session in ${g.folder}`} side="right">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => newSessionIn(g.folder)}
                    disabled={busy}
                    aria-label={`New session in ${g.name}`}
                    className="size-6 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/folder:opacity-100"
                  >
                    <Plus className="size-3.5" />
                  </Button>
                </Hint>
              </div>
              {isOpen &&
                shown.map((s) => {
                  const active = s.sessionId === currentSessionId;
                  const showMenuBtn = hovered === s.sessionId || menuFor === s.sessionId;
                  const isNew = active && !rows.some((r) => r.sessionId === s.sessionId);
                  return (
                    <div
                      key={s.sessionId}
                      role="link"
                      tabIndex={0}
                      className={cn(
                        "relative flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-[13px] outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50",
                        active
                          ? "bg-accent font-medium text-foreground before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-primary"
                          : "text-foreground/80 hover:bg-accent/50 hover:text-foreground"
                      )}
                      onMouseEnter={() => setHovered(s.sessionId)}
                      onMouseLeave={() => setHovered((h) => (h === s.sessionId ? null : h))}
                      onClick={() => renaming?.sessionId !== s.sessionId && openSession(s.sessionId)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === "Enter" && renaming?.sessionId !== s.sessionId) openSession(s.sessionId);
                      }}
                      title={s.title}
                      aria-current={active ? "page" : undefined}
                    >
                      <StatusDot
                        tone={s.status === "working" ? "success" : s.status === "waiting" ? "approval" : "none"}
                        pulse={s.status === "working"}
                        aria-label={s.status === "idle" ? undefined : s.status === "working" ? "Working" : "Waiting for you"}
                      />
                      {renaming?.sessionId === s.sessionId ? (
                        <Input
                          autoFocus
                          value={renaming.value}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setOverlay({ kind: "rename", sessionId: s.sessionId, value: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void submitRename();
                            if (e.key === "Escape") closeOverlay();
                          }}
                          onBlur={() => void submitRename()}
                          className="h-6 flex-1 px-1.5 text-[13px] md:text-[13px]"
                          aria-label="Session title"
                        />
                      ) : (
                        <span className="min-w-0 flex-1 truncate">{s.title}</span>
                      )}
                      {s.forked && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded border border-blue-400/25 px-1 text-[10px] text-blue-200">
                          <GitFork className="size-2.5" />
                          fork
                        </span>
                      )}
                      {showMenuBtn && !isNew ? (
                        <DropdownMenu
                          open={menuFor === s.sessionId}
                          onOpenChange={(o) =>
                            setOverlay((cur) =>
                              o ? { kind: "menu", sessionId: s.sessionId } : cur.kind === "menu" ? NO_OVERLAY : cur
                            )
                          }
                        >
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              onClick={(e) => e.stopPropagation()}
                              aria-label="Session actions"
                              className="-mr-1 size-6 text-muted-foreground hover:bg-background/60 hover:text-foreground data-[state=open]:bg-background/60"
                            >
                              <Ellipsis className="size-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent
                            align="end"
                            className="min-w-36"
                            onClick={(e) => e.stopPropagation()}
                            // Rename focuses its input: don't hand focus back to the trigger.
                            onCloseAutoFocus={(e) => e.preventDefault()}
                          >
                            <DropdownMenuItem
                              onSelect={() => setOverlay({ kind: "rename", sessionId: s.sessionId, value: s.title })}
                            >
                              <Pencil /> Rename
                            </DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => fork(s.sessionId)}>
                              <GitFork /> Fork
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : (
                        <span className="min-w-6 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground">
                          {isNew ? "" : timeAgo(s.lastModified, now)}
                        </span>
                      )}
                    </div>
                  );
                })}
              {isOpen && g.sessions.length > limit && (
                <button
                  className="ml-6 mt-0.5 rounded px-1.5 py-1 text-xs text-blue-300 outline-none hover:text-blue-200 hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  onClick={() => setLimits((l) => ({ ...l, [key]: limit + GROUP_PAGE_SIZE }))}
                >
                  Show more ({g.sessions.length - limit})
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="shrink-0 border-t p-2">
        <Button
          variant="ghost"
          onClick={() => void newFolder()}
          disabled={busy}
          className="h-8 w-full justify-start gap-2 border border-dashed border-input px-2.5 text-[13px] font-normal text-muted-foreground hover:border-solid hover:text-foreground"
        >
          {busy ? <Loader2 className="size-4 animate-spin" /> : <FolderPlus className="size-4" />} New folder…
        </Button>
      </div>

      <div
        className="absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-primary/0 after:transition-colors hover:after:bg-primary/60"
        onMouseDown={onResizeStart}
        title="Drag to resize"
        aria-hidden
      />
      {confirmDialog}
    </aside>
  );
}
