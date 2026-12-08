"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowUp,
  Bot,
  Brain,
  ChevronRight,
  CircleAlert,
  Cog,
  Eye,
  Info,
  Loader2,
  MessageSquare,
  MousePointerClick,
  OctagonX,
  PanelRightOpen,
  Square,
  Terminal,
  Workflow,
  Wrench,
} from "lucide-react";
import type { ActivityPayload, BackgroundTaskPayload, BoxStatePayload } from "@/protocol";
import { formatElapsed } from "../state/agent-status";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { Hint, StatusDot } from "@/components/chrome";
import { SidePanel } from "@/components/side-panel";
import { ACTIVITY_PANEL_WIDTH } from "@/lib/panel-width";
import {
  ALL_TAB,
  MAIN_TAB,
  UNDELIVERED_LABEL,
  WAITING_LABEL,
  activityCategory,
  backgroundTaskKind,
  activityDetail,
  buildChat,
  buildTabs,
  isThought,
  selectActivities,
  shortToolName,
  stepsSummary,
  thoughtText,
  type ChatItem,
} from "../state/activity-view";
import { ChatMarkdown } from "./chat-markdown";
import { AttachButton, AttachmentChips, useAttachments, useFileDrop } from "@/components/attachments";
import { textAfterSend } from "@/shared/attachments";
import { useInputHistory } from "../hooks/use-input-history";

/**
 * Activity side panel (D2/D3/D4), styled as a Claude chat: the user's
 * messages are right bubbles, the agent's text is plain Markdown prose, its
 * reasoning is a "Thinking" row, and each run of tool calls folds into one
 * grey "Used N tools" row.
 * The parent owns `open` (user clicks + the Auto open switch's sends/turn end).
 */

export interface ActivityPanelProps {
  open: boolean;
  onToggle: () => void;
  /** Saved width (px) and its setter (drag handle on the panel's left edge). */
  width: number;
  onWidthChange: (width: number) => void;
  /** Auto open/close switch (global): on = a main-agent send opens the panel, its turn's end closes it. */
  autoOpen: boolean;
  onAutoOpenChange: (on: boolean) => void;
  /** Loading/saving the panel's prefs failed (shown under the title bar). */
  prefsError?: string | null;
  onDismissPrefsError?: () => void;
  activities: ActivityPayload[];
  boxes: BoxStatePayload[];
  /** Main agent is mid-turn: dot on the Main tab + its ■ Stop shows. */
  mainWorking: boolean;
  /** The main agent's running background tasks (Background strip). */
  backgroundTasks: BackgroundTaskPayload[];
  /** ■ in the Main tab: the main agent's current turn only (sub-agents + background tasks keep running). */
  onStopMain: () => void;
  /** ■ in a box tab: that sub-agent only. */
  onStopBox: (box: string) => void;
  /** ■ on a Background row: that background task only. */
  onStopTask: (taskId: string) => void;
  /** ⛔ Stop all (title bar): main + every sub-agent + every background task of this session. */
  onStopAll: () => void;
  /** Composer: send `text` (+ uploaded file paths) to main (box undefined) or one sub-agent. Resolves to an error text or null. */
  onSend: (text: string, box?: string, attachments?: string[]) => Promise<string | null>;
  /** For the composer's file uploads (POST /api/sessions/<id>/uploads). */
  sessionId: string;
}

export function ActivityPanel({
  sessionId,
  open,
  onToggle,
  width,
  onWidthChange,
  autoOpen,
  onAutoOpenChange,
  prefsError,
  onDismissPrefsError,
  activities,
  boxes,
  mainWorking,
  backgroundTasks,
  onStopMain,
  onStopBox,
  onStopTask,
  onStopAll,
  onSend,
}: ActivityPanelProps) {
  const [tabId, setTabId] = useState<string>(MAIN_TAB);

  const tabs = useMemo(() => buildTabs(activities, boxes, mainWorking), [activities, boxes, mainWorking]);
  const activeTab = tabs.some((t) => t.id === tabId) ? tabId : MAIN_TAB;
  const chat = useMemo(() => buildChat(selectActivities(activities, activeTab)), [activities, activeTab]);
  const activeWorking = tabs.find((t) => t.id === activeTab)?.working ?? false;

  // Stick to the bottom while the user is already there.
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  useEffect(() => {
    const el = listRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [chat, open]);

  // Closed = gone (reopen from the header's Activity button or the floating pill).
  if (!open) return null;

  const liveBoxes = new Set(boxes.filter((b) => !b.ended).map((b) => b.box));
  const anyStoppable = mainWorking || liveBoxes.size > 0 || backgroundTasks.length > 0;
  /** The tab's ■ Stop handler, or null when that agent isn't running. */
  const stopFor = (id: string): (() => void) | null => {
    if (id === MAIN_TAB) return mainWorking ? onStopMain : null;
    if (id.startsWith("box:")) {
      const box = id.slice(4);
      return liveBoxes.has(box) ? () => onStopBox(box) : null;
    }
    return null;
  };
  const last = chat[chat.length - 1];
  // "Working" row at the end while the agent runs but nothing is streaming yet.
  const showWorking = activeWorking && !(last && ((last.type === "text" && last.streaming) || (last.type === "steps" && last.running)));

  return (
    <SidePanel
      side="right"
      icon={Activity}
      title="Activity"
      width={width}
      limits={ACTIVITY_PANEL_WIDTH}
      onWidthChange={onWidthChange}
      onHide={onToggle}
      hideShortcut="Ctrl Alt B"
      error={prefsError}
      onDismissError={onDismissPrefsError}
      actions={
        <>
        <Hint
          label={
            autoOpen
              ? "On: a message to the main agent opens this panel, and it closes when the agent finishes. Click to turn off (all sessions)."
              : "Off: the panel stays as you set it. Click to open it on send and close it when the agent finishes (all sessions)."
          }
        >
          <Button
            variant="outline"
            size="sm"
            onClick={() => onAutoOpenChange(!autoOpen)}
            aria-pressed={autoOpen}
            className={cn(
              "h-7 gap-1 px-2 text-[11px]",
              autoOpen
                ? "border-primary/60 bg-primary/15 text-foreground hover:bg-primary/25"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <PanelRightOpen className="size-3" /> Auto open
          </Button>
        </Hint>
        <Hint label="Stop all: the main agent, every sub-agent and every background task (session stays resumable)">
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
        </>
      }
    >
      {backgroundTasks.length > 0 ? <BackgroundStrip tasks={backgroundTasks} onStop={onStopTask} /> : null}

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

      <div
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="scrollbar-thin flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4"
      >
        {chat.length === 0 && !showWorking ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 pb-10 text-center">
            <div className="grid size-10 place-items-center rounded-full border bg-muted/50 text-muted-foreground">
              <MessageSquare className="size-4" />
            </div>
            <div className="space-y-1">
              <div className="text-sm font-medium">No messages yet.</div>
              <div className="text-xs text-muted-foreground">
                Your messages, the agent&apos;s replies and its tool use show up here.
              </div>
            </div>
          </div>
        ) : (
          chat.map((item) => <ChatRow key={item.id} item={item} showAgent={activeTab === ALL_TAB} />)
        )}
        {showWorking ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" /> Working…
          </div>
        ) : null}
      </div>

      {activeTab !== ALL_TAB ? (
        <AgentComposer
          key={activeTab}
          sessionId={sessionId}
          label={tabs.find((t) => t.id === activeTab)?.label ?? "Main"}
          isMain={activeTab === MAIN_TAB}
          ended={activeTab.startsWith("box:") && !liveBoxes.has(activeTab.slice(4))}
          onStop={stopFor(activeTab)}
          onSend={(text, attachments) => onSend(text, activeTab === MAIN_TAB ? undefined : activeTab.slice(4), attachments)}
        />
      ) : null}
    </SidePanel>
  );
}

// ------------------------------------------------------------ background

const TASK_ICONS = { agent: Bot, shell: Terminal, monitor: Eye, workflow: Workflow, task: Cog } as const;
const TASK_LABELS = { agent: "Sub-agent", shell: "Shell", monitor: "Monitor", workflow: "Workflow", task: "Task" } as const;

/**
 * The main agent's running background tasks (sub-agents, shells started
 * with run_in_background, monitors, workflows …): one row each with its
 * elapsed time and its own ■ (stops that task only).
 */
function BackgroundStrip({ tasks, onStop }: { tasks: BackgroundTaskPayload[]; onStop: (taskId: string) => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <section aria-label="Background tasks" className="shrink-0 border-b bg-muted/20 px-3 py-2">
      <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
        Background · {tasks.length}
      </div>
      <ul className="space-y-1">
        {tasks.map((t) => {
          const kind = backgroundTaskKind(t.taskType);
          const Icon = TASK_ICONS[kind];
          const started = Date.parse(t.startedAt);
          return (
            <li key={t.taskId} className="flex min-w-0 items-center gap-2 text-xs" data-task-id={t.taskId}>
              <Hint label={`${TASK_LABELS[kind]} (${t.taskType})`}>
                <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-label={TASK_LABELS[kind]} />
              </Hint>
              <span className="min-w-0 flex-1 truncate text-foreground/85" title={t.description || t.taskId}>
                {t.description || t.taskId}
              </span>
              <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                {Number.isFinite(started) ? formatElapsed(now - started) : ""}
              </span>
              <Hint label={`Stop this ${TASK_LABELS[kind].toLowerCase()} (the agent keeps running)`}>
                <button
                  onClick={() => onStop(t.taskId)}
                  aria-label={`Stop background task ${t.description || t.taskId}`}
                  className="grid size-5 shrink-0 place-items-center rounded-full bg-foreground/90 text-background outline-none transition-opacity hover:opacity-80 focus-visible:ring-[3px] focus-visible:ring-ring/50"
                >
                  <Square className="size-2 fill-current" />
                </button>
              </Hint>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// ------------------------------------------------------------------ rows

function ChatRow({ item, showAgent }: { item: ChatItem; showAgent: boolean }) {
  const agentLabel = showAgent && item.agent !== MAIN_TAB ? item.agent : null;
  const time = formatTime(item.timestamp);
  switch (item.type) {
    case "user":
      return (
        <div className="flex flex-col items-end gap-1" title={time}>
          {agentLabel ? <AgentLabel name={`You → ${agentLabel}`} /> : null}
          <UserBubble item={item} />
          {item.waiting ? (
            <div className="flex items-center gap-1 pr-1 text-[10px] text-muted-foreground/80" data-waiting="true">
              <Loader2 className="size-2.5 animate-spin" />
              {WAITING_LABEL}
            </div>
          ) : item.undelivered ? (
            <div className="pr-1 text-[10px] text-muted-foreground/80">{UNDELIVERED_LABEL}</div>
          ) : null}
        </div>
      );
    case "text":
      return (
        <div className="space-y-1" title={time}>
          {agentLabel ? <AgentLabel name={agentLabel} /> : null}
          <ChatMarkdown text={item.text} />
          {item.streaming ? <StatusDot tone="waiting" pulse aria-label="Writing" /> : null}
        </div>
      );
    case "steps":
      return (
        <div className="space-y-1">
          {agentLabel ? <AgentLabel name={agentLabel} /> : null}
          <StepsRow steps={item.steps} running={item.running} time={time} />
        </div>
      );
    default:
      return <NoticeRow item={item} agentLabel={agentLabel} time={time} />;
  }
}

function AgentLabel({ name }: { name: string }) {
  return <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">{name}</div>;
}

function UserBubble({ item }: { item: Extract<ChatItem, { type: "user" }> }) {
  const slide = item.slide;
  return (
    <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-muted px-3.5 py-2 text-[13px] leading-relaxed text-foreground">
      {slide ? (
        <div className="space-y-1">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <MousePointerClick className="size-3.5" />
            Clicked <span className="font-mono text-foreground/90">{slide.action}</span>
          </div>
          {slide.fields.map((f) => (
            <div key={f.key} className="text-xs">
              <span className="text-muted-foreground">{f.key}: </span>
              {f.value}
            </div>
          ))}
          {slide.text ? <div>{slide.text}</div> : null}
        </div>
      ) : (
        item.text
      )}
    </div>
  );
}

/**
 * The model's reasoning: "Thinking…" with the latest lines while it streams,
 * then a closed "Thought" row that opens to the full text (grey, left rule).
 */
function ThinkingRow({ text, streaming }: { text: string; streaming: boolean }) {
  const [open, setOpen] = useState(false);
  const shown = open || streaming;
  return (
    <div>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={shown}
        className="flex max-w-full items-center gap-1.5 rounded-md py-0.5 text-left text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <Brain className={cn("size-3.5 shrink-0", streaming && "animate-wa-pulse")} />
        <span>{streaming ? "Thinking…" : "Thought"}</span>
        <ChevronRight className={cn("size-3 shrink-0 transition-transform duration-150", shown && "rotate-90")} />
      </button>
      {shown ? (
        <div
          className={cn(
            "mt-1.5 border-l pl-3 text-muted-foreground animate-in fade-in-0 duration-150 [&_*]:!text-muted-foreground",
            streaming && !open && "scrollbar-thin max-h-24 overflow-y-auto"
          )}
        >
          <ChatMarkdown text={streaming && !open ? lastLines(text, 6) : text} />
        </div>
      ) : null}
    </div>
  );
}

function lastLines(text: string, n: number): string {
  const lines = text.trimEnd().split("\n");
  return lines.length > n ? lines.slice(-n).join("\n") : text;
}

/**
 * One grey line for a run of thinking + tool calls between two messages;
 * opens to every thought and tool call in order. While it runs it names what
 * happens now ("Thinking…" with the latest lines, or "Running Grep…").
 */
function StepsRow({ steps, running, time }: { steps: ActivityPayload[]; running: boolean; time: string }) {
  const [open, setOpen] = useState(false);
  // A lone thought (no tools around it) stays the plain Thinking row.
  if (steps.length === 1 && isThought(steps[0])) {
    return <ThinkingRow text={thoughtText(steps[0])} streaming={steps[0].status === "running"} />;
  }
  const failedCount = steps.filter((s) => s.status === "failed" || s.kind === "error").length;
  const failed = failedCount > 0;
  let live: ActivityPayload | undefined;
  if (running) for (const s of steps) if (s.status === "running") live = s;
  const liveThought = live !== undefined && isThought(live);
  const label = live ? (liveThought ? "Thinking…" : `Running ${stepName(live)}…`) : stepsSummary(steps);
  const Icon = liveThought ? Brain : running ? Loader2 : failed ? CircleAlert : Wrench;
  return (
    <div>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={time}
        className="group flex max-w-full items-center gap-1.5 rounded-md py-0.5 text-left text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <Icon
          className={cn(
            "size-3.5 shrink-0",
            liveThought ? "animate-wa-pulse" : running && "animate-spin",
            failed && !running && "text-red-400"
          )}
        />
        <span className="truncate">{label}</span>
        {/* Stays while the agent keeps working, so a failed step is never hidden by the spinner. */}
        {failed ? (
          <span className="shrink-0 rounded bg-red-400/10 px-1.5 py-px text-[10px] font-medium text-red-300">
            {failedCount} failed
          </span>
        ) : null}
        <ChevronRight className={cn("size-3 shrink-0 transition-transform duration-150", open && "rotate-90")} />
      </button>
      {open ? (
        <div className="mt-1.5 space-y-0.5 border-l pl-3 animate-in fade-in-0 duration-150">
          {steps.map((s) =>
            isThought(s) ? (
              <ThinkingRow key={s.activityId} text={thoughtText(s)} streaming={s.status === "running"} />
            ) : (
              <StepLine key={s.activityId} step={s} />
            )
          )}
        </div>
      ) : live && liveThought ? (
        <div className="scrollbar-thin mt-1.5 max-h-24 overflow-y-auto border-l pl-3 text-muted-foreground animate-in fade-in-0 duration-150 [&_*]:!text-muted-foreground">
          <ChatMarkdown text={lastLines(thoughtText(live), 6)} />
        </div>
      ) : null}
    </div>
  );
}

function stepName(step: ActivityPayload): string {
  const tool = (step.rawEvent as { tool?: unknown } | undefined)?.tool;
  return shortToolName(typeof tool === "string" ? tool : step.title.replace(/^Tool: /, ""));
}

function StepLine({ step }: { step: ActivityPayload }) {
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState(false);
  const thought = activityCategory(step) === "thought";
  const failed = step.status === "failed" || step.kind === "error";
  const running = step.status === "running";
  const name = thought ? "Thinking" : stepName(step);
  const Icon = running ? Loader2 : failed ? CircleAlert : thought ? Brain : step.kind === "tool" ? Wrench : Info;
  return (
    <div>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={formatTime(step.timestamp)}
        className="flex w-full min-w-0 items-center gap-1.5 rounded py-0.5 text-left text-xs outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <Icon className={cn("size-3 shrink-0 text-muted-foreground", running && "animate-spin", failed && "text-red-400")} />
        <span className="shrink-0 font-medium text-foreground/85">{name}</span>
        {step.description && !thought ? (
          <span className="min-w-0 truncate text-muted-foreground">{step.description}</span>
        ) : null}
      </button>
      {open ? (
        <div className="mb-1.5 mt-1 animate-in fade-in-0 duration-150">
          <pre className="scrollbar-thin max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-background/80 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground/85">
            {raw ? safeJson(step) : activityDetail(step) || "(no details)"}
          </pre>
          <div className="mt-1 flex justify-end">
            <button
              onClick={() => setRaw((v) => !v)}
              aria-pressed={raw}
              className={cn(
                "h-5 rounded border px-1.5 font-mono text-[10px] outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50",
                raw ? "border-primary/50 bg-primary/15 text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"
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

function NoticeRow({
  item,
  agentLabel,
  time,
}: {
  item: Extract<ChatItem, { type: "notice" }>;
  agentLabel: string | null;
  time: string;
}) {
  const [open, setOpen] = useState(false);
  const error = item.tone === "error";
  const Icon = error ? CircleAlert : Info;
  const body = (
    <>
      <Icon className={cn("size-3.5 shrink-0", error && "text-red-400")} />
      <span className={cn("min-w-0", error && "text-red-300")}>
        {agentLabel ? `${agentLabel}: ` : ""}
        {item.text}
      </span>
      {item.detail ? <ChevronRight className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} /> : null}
    </>
  );
  return (
    <div title={time}>
      {item.detail ? (
        <button
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex max-w-full items-center gap-1.5 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          {body}
        </button>
      ) : (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">{body}</div>
      )}
      {open && item.detail ? (
        <div className="mt-1.5 rounded-lg border bg-background/60 px-3 py-2 animate-in fade-in-0 duration-150">
          <ChatMarkdown text={item.detail} />
        </div>
      ) : null}
    </div>
  );
}

// -------------------------------------------------------------- composer

/**
 * Claude-style message box at the bottom of the Main / sub-agent tab:
 * Enter sends (Shift+Enter = newline); busy agent → steer, idle → new turn.
 * Files (📎, drop, paste) show as chips and are uploaded before the send;
 * a message may be files only.
 * The round button is ↑ Send — or ■ Stop while that agent runs and the box
 * is empty (typing turns it back into Send, to steer). An ended sub-agent
 * keeps the box, disabled.
 */
function AgentComposer({
  sessionId,
  label,
  isMain,
  ended,
  onStop,
  onSend,
}: {
  sessionId: string;
  label: string;
  isMain: boolean;
  ended: boolean;
  onStop: (() => void) | null;
  onSend: (text: string, attachments: string[]) => Promise<string | null>;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attachments = useAttachments(sessionId);
  const history = useInputHistory(sessionId);
  const drop = useFileDrop(attachments.add, ended || sending);
  const hasText = text.trim().length > 0;
  const hasFiles = attachments.files.length > 0;
  const canSend = !ended && !sending && (hasText || hasFiles);
  const showStop = onStop !== null && !hasText && !hasFiles;
  const shownError = error ?? attachments.error;

  // Grows with the text up to max-h-40.
  const boxRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(40, el.scrollHeight)}px`;
  }, [text]);

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setError(null);
    // The box stays editable while sending: only what this send carries
    // (the text and files as they are now) is cleared on success.
    const sentText = text;
    // Files first: the message carries their saved paths.
    const uploaded = await attachments.upload();
    if (uploaded === null) {
      setSending(false);
      return;
    }
    const err = await onSend(sentText.trim(), uploaded.paths);
    setSending(false);
    if (err) setError(err);
    else {
      history.record(sentText);
      setText((current) => textAfterSend(current, sentText));
      attachments.removeSent(uploaded.ids);
    }
  };

  return (
    <div className="shrink-0 px-3 pb-3 pt-1">
      {shownError ? <div className="mb-1.5 px-1 text-[11px] text-red-300">{shownError}</div> : null}
      <div
        className={cn(
          "rounded-2xl border bg-background/80 p-2 shadow-sm transition-colors focus-within:border-ring/60",
          ended && "opacity-60",
          drop.dragging && "border-primary/70 bg-primary/10"
        )}
        onClick={() => boxRef.current?.focus()}
        {...drop.props}
      >
        <AttachmentChips files={attachments.files} uploading={attachments.uploading} onRemove={attachments.remove} />
        <textarea
          onPaste={ended ? undefined : attachments.onPaste}
          ref={boxRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onFocus={() => history.refresh()}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
              return;
            }
            history.onKeyDown(e, setText);
          }}
          disabled={ended}
          autoComplete="off"
          rows={1}
          aria-label={isMain ? "Message the main agent" : `Message sub-agent ${label}`}
          placeholder={ended ? "This sub-agent has ended" : `Message ${label}…`}
          className="scrollbar-thin box-border block max-h-40 min-h-10 w-full resize-none bg-transparent px-1.5 py-1 text-[13px] leading-5 text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1">
            <AttachButton onFiles={attachments.add} disabled={ended || sending} />
            <span className="truncate text-[10px] text-muted-foreground/80">
              {ended
                ? ""
                : attachments.uploading
                  ? "Uploading files…"
                  : drop.dragging
                    ? "Drop to attach"
                    : onStop
                      ? "Working · a message steers it"
                      : "Enter to send · Shift+Enter new line"}
            </span>
          </div>
          {showStop ? (
            <Hint label={isMain ? "Stop the main agent's current turn (sub-agents and background tasks keep running)" : `Stop the sub-agent "${label}"`}>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onStop?.();
                }}
                aria-label={isMain ? "Stop main agent" : `Stop sub-agent ${label}`}
                className="grid size-8 shrink-0 place-items-center rounded-full bg-foreground text-background outline-none transition-opacity hover:opacity-85 focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                <Square className="size-3 fill-current" />
              </button>
            </Hint>
          ) : (
            <Hint label={onStop ? "Send (Enter) — steers the running agent" : "Send (Enter)"}>
              <span tabIndex={canSend ? -1 : 0} className="flex shrink-0 rounded-full outline-none">
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    void send();
                  }}
                  disabled={!canSend}
                  aria-label="Send message"
                  className="grid size-8 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground outline-none transition-opacity hover:opacity-90 focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {sending ? <Loader2 className="size-4 animate-spin" /> : <ArrowUp className="size-4" />}
                </button>
              </span>
            </Hint>
          )}
        </div>
      </div>
    </div>
  );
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
