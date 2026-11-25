"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Brain,
  ChevronRight,
  CircleAlert,
  Info,
  MessageSquare,
  OctagonX,
  PanelRightClose,
  SendHorizontal,
  Square,
  Wrench,
} from "lucide-react";
import type { ActivityPayload, BoxStatePayload } from "@/protocol";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { Hint, PanelHeader, StatusDot } from "@/components/chrome";
import {
  ALL_TAB,
  MAIN_TAB,
  activityAgent,
  activityCategory,
  activityDetail,
  buildTabs,
  selectActivities,
  type ActivityFilter,
} from "../state/activity-view";

/**
 * Activity side panel (D2/D3/D4): right side of the canvas, ~340px; gone
 * when closed (the header's Activity button reopens it). Opens/closes ONLY
 * via user action — the parent owns `open` (useActivityPanel) so other UI
 * can open it too.
 */

export const ACTIVITY_PANEL_WIDTH = 340;

export interface ActivityPanelProps {
  open: boolean;
  onToggle: () => void;
  activities: ActivityPayload[];
  boxes: BoxStatePayload[];
  /** Main agent currently working (dot on the Main tab). */
  mainWorking: boolean;
  /** Main agent is mid-turn — its ■ Stop shows. */
  mainStoppable: boolean;
  /** ■ in the Main tab: the main agent's current turn only (sub-agents keep running). */
  onStopMain: () => void;
  /** ■ in a box tab: that sub-agent only. */
  onStopBox: (box: string) => void;
  /** ⛔ Stop all (title bar): main + every sub-agent of this session. */
  onStopAll: () => void;
  /** Composer: send `text` to main (box undefined) or one sub-agent. Resolves to an error text or null. */
  onSend: (text: string, box?: string) => Promise<string | null>;
}

const FILTERS: { id: ActivityFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "thoughts", label: "Thoughts" },
  { id: "tools", label: "Tools" },
];

export function ActivityPanel({
  open,
  onToggle,
  activities,
  boxes,
  mainWorking,
  mainStoppable,
  onStopMain,
  onStopBox,
  onStopAll,
  onSend,
}: ActivityPanelProps) {
  const [tabId, setTabId] = useState<string>(MAIN_TAB);
  const [filter, setFilter] = useState<ActivityFilter>("all");

  const tabs = useMemo(() => buildTabs(activities, boxes, mainWorking), [activities, boxes, mainWorking]);
  const activeTab = tabs.some((t) => t.id === tabId) ? tabId : MAIN_TAB;
  const visible = useMemo(() => selectActivities(activities, activeTab, filter), [activities, activeTab, filter]);

  // Stick to the bottom while the user is already there.
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  useEffect(() => {
    const el = listRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [visible, open]);

  // Closed = gone (reopen from the header's Activity button or the floating pill).
  if (!open) return null;

  const liveBoxes = new Set(boxes.filter((b) => !b.ended).map((b) => b.box));
  const anyStoppable = mainStoppable || liveBoxes.size > 0;
  /** The tab's ■ Stop handler, or null when that agent isn't running. */
  const stopFor = (id: string): (() => void) | null => {
    if (id === MAIN_TAB) return mainStoppable ? onStopMain : null;
    if (id.startsWith("box:")) {
      const box = id.slice(4);
      return liveBoxes.has(box) ? () => onStopBox(box) : null;
    }
    return null;
  };

  return (
    <aside
      aria-label="Activity"
      className="flex min-h-0 shrink-0 flex-col border-l bg-card/40 animate-in fade-in-0 slide-in-from-right-4 duration-200"
      style={{ width: ACTIVITY_PANEL_WIDTH }}
    >
      <PanelHeader icon={Activity} title="Activity">
        <Hint label="Stop all: the main agent and every sub-agent (session stays resumable)">
          <span tabIndex={anyStoppable ? -1 : 0} className="rounded-md outline-none">
            <Button
              variant="outline"
              size="sm"
              onClick={onStopAll}
              disabled={!anyStoppable}
              className={cn(
                "h-7 gap-1 px-2 text-[11px]",
                anyStoppable && "border-red-400/40 text-red-300 hover:bg-red-500/15 hover:text-red-200"
              )}
            >
              <OctagonX className="size-3" /> Stop all
            </Button>
          </span>
        </Hint>
        <Hint label="Collapse activity panel">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onToggle}
            aria-label="Collapse activity panel"
            className="size-7 text-muted-foreground hover:text-foreground"
          >
            <PanelRightClose className="size-4" />
          </Button>
        </Hint>
      </PanelHeader>

      <Tabs value={activeTab} onValueChange={setTabId} className="shrink-0 gap-0">
        <TabsList className="scrollbar-thin h-9 w-full justify-start gap-0 overflow-x-auto rounded-none border-b bg-transparent p-0 px-1.5">
          {tabs.map((t) => (
            <TabsTrigger
              key={t.id}
              value={t.id}
              className="h-full flex-none rounded-none border-0 border-b-2 border-transparent px-2.5 text-xs data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none"
            >
              {t.label}
              {t.working && t.id !== ALL_TAB ? <StatusDot tone="waiting" pulse aria-label="Working" /> : null}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      <div className="flex shrink-0 items-center gap-2 px-3 py-2.5">
        <div role="group" aria-label="Filter activity" className="inline-flex rounded-md bg-muted/70 p-0.5">
          {FILTERS.map((f) => {
            const selected = f.id === filter;
            return (
              <button
                key={f.id}
                onClick={() => setFilter(f.id)}
                aria-pressed={selected}
                className={cn(
                  "h-6 rounded-[5px] px-2.5 text-[11px] font-medium outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50",
                  selected ? "bg-accent text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                )}
              >
                {f.label}
              </button>
            );
          })}
        </div>
        <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">
          {visible.length} {visible.length === 1 ? "event" : "events"}
        </span>
      </div>

      <div
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="scrollbar-thin flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-2.5 pb-3"
      >
        {visible.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 pb-10 text-center">
            <div className="grid size-10 place-items-center rounded-full border bg-muted/50 text-muted-foreground">
              <Activity className="size-4" />
            </div>
            <div className="space-y-1">
              <div className="text-sm font-medium">No activity yet.</div>
              <div className="text-xs text-muted-foreground">
                Tool calls, thoughts and messages show up here while the agent works.
              </div>
            </div>
          </div>
        ) : (
          visible.map((a) => <ActivityCard key={a.activityId} activity={a} showAgent={activeTab === ALL_TAB} />)
        )}
      </div>

      {activeTab !== ALL_TAB ? (
        <AgentComposer
          key={activeTab}
          label={tabs.find((t) => t.id === activeTab)?.label ?? "Main"}
          isMain={activeTab === MAIN_TAB}
          ended={activeTab.startsWith("box:") && !liveBoxes.has(activeTab.slice(4))}
          onStop={stopFor(activeTab)}
          onSend={(text) => onSend(text, activeTab === MAIN_TAB ? undefined : activeTab.slice(4))}
        />
      ) : null}
    </aside>
  );
}

/**
 * Message box at the bottom of the Main / sub-agent tab: Enter sends
 * (Shift+Enter = newline); busy agent → steer, idle → new turn. The ■ Stop
 * sits next to Send and shows only while that agent is running. An ended
 * sub-agent keeps the box, disabled.
 */
function AgentComposer({
  label,
  isMain,
  ended,
  onStop,
  onSend,
}: {
  label: string;
  isMain: boolean;
  ended: boolean;
  onStop: (() => void) | null;
  onSend: (text: string) => Promise<string | null>;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSend = !ended && !sending && text.trim().length > 0;

  // One line tall (same 32px as Send / ■); grows with the text up to max-h-32.
  const boxRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(32, el.scrollHeight + 2)}px`;
  }, [text]);

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setError(null);
    const err = await onSend(text.trim());
    setSending(false);
    if (err) setError(err);
    else setText("");
  };

  return (
    <div className="shrink-0 border-t p-2.5">
      {error ? <div className="mb-1.5 text-[11px] text-red-300">{error}</div> : null}
      <div className="flex items-end gap-1.5">
        <textarea
          ref={boxRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
          disabled={ended}
          rows={1}
          aria-label={isMain ? "Message the main agent" : `Message sub-agent ${label}`}
          placeholder={ended ? "This sub-agent has ended" : `Message ${label}…`}
          className="scrollbar-thin box-border block h-8 max-h-32 min-h-8 flex-1 resize-none rounded-md border bg-background/80 px-2.5 py-[7px] text-xs leading-4 text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
        />
        <Hint label="Send (Enter) — steers the agent if it is working">
          <span tabIndex={canSend ? -1 : 0} className="flex shrink-0 rounded-md outline-none">
            <Button size="icon-sm" onClick={() => void send()} disabled={!canSend} aria-label="Send message" className="size-8 shrink-0">
              <SendHorizontal className="size-3.5" />
            </Button>
          </span>
        </Hint>
        {onStop ? (
          <Hint label={isMain ? "Stop the main agent's current turn (sub-agents keep running)" : `Stop the sub-agent "${label}"`}>
            <button
              onClick={onStop}
              aria-label={isMain ? "Stop main agent" : `Stop sub-agent ${label}`}
              className="grid size-8 place-items-center rounded-md border border-red-400/40 bg-red-500/15 text-red-200 outline-none transition-colors hover:bg-red-500/30 focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              <Square className="size-3 fill-current" />
            </button>
          </Hint>
        ) : null}
      </div>
    </div>
  );
}

function ActivityCard({ activity, showAgent }: { activity: ActivityPayload; showAgent: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [raw, setRaw] = useState(false);
  const { Icon, color } = cardIcon(activity);
  const running = activity.status === "running";
  const failed = activity.status === "failed" || activity.kind === "error";
  const agent = activityAgent(activity);

  return (
    <div
      className={cn(
        "shrink-0 rounded-lg border bg-card/70 transition-colors hover:border-input",
        failed && "border-red-400/30 bg-red-500/[0.04] hover:border-red-400/50",
        expanded && "border-input bg-card"
      )}
    >
      <button
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <ChevronRight
          className={cn(
            "mt-0.5 size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-150",
            expanded && "rotate-90"
          )}
        />
        <Icon className={cn("mt-0.5 size-3.5 shrink-0", color)} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{activity.title}</span>
            {showAgent && agent !== MAIN_TAB ? (
              <Badge variant="outline" className="h-4 px-1 text-[10px] font-medium text-blue-200">
                {agent}
              </Badge>
            ) : null}
            {running ? <StatusDot tone="waiting" pulse aria-label="In progress" title="In progress" /> : null}
            <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground/80">
              {formatTime(activity.timestamp)}
            </span>
          </div>
          {!expanded && activity.description ? (
            <div className="mt-0.5 line-clamp-2 break-words text-xs leading-relaxed text-muted-foreground">
              {activity.description}
            </div>
          ) : null}
        </div>
      </button>

      {expanded ? (
        <div className="px-2.5 pb-2.5 animate-in fade-in-0 duration-150">
          <pre className="scrollbar-thin max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-background/80 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground/85">
            {raw ? safeJson(activity) : activityDetail(activity) || "(no details)"}
          </pre>
          <div className="mt-1.5 flex justify-end">
            <button
              onClick={() => setRaw((v) => !v)}
              aria-pressed={raw}
              className={cn(
                "h-5 rounded border px-1.5 font-mono text-[10px] outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50",
                raw
                  ? "border-primary/50 bg-primary/15 text-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground"
              )}
            >
              Raw
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function cardIcon(a: ActivityPayload): { Icon: typeof Activity; color: string } {
  if (a.kind === "error" || a.status === "failed") return { Icon: CircleAlert, color: "text-red-400" };
  const category = activityCategory(a);
  if (category === "tool") return { Icon: Wrench, color: "text-amber-300" };
  if (category === "thought") {
    const t = (a.rawEvent as { type?: string } | undefined)?.type ?? "";
    return t.startsWith("thinking")
      ? { Icon: Brain, color: "text-violet-300" }
      : { Icon: MessageSquare, color: "text-sky-300" };
  }
  return { Icon: Info, color: "text-muted-foreground" };
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
