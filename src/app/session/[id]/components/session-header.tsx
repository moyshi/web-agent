"use client";

import React from "react";
import {
  Bug,
  ExternalLink,
  CircleHelp,
  FolderOpen,
  Gauge,
  MessageCircleQuestion,
  RotateCcw,
  GitBranch,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Settings,
  Shield,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { settingsHref } from "@/lib/connection-labels";
import { ModelPicker, type ModelPick } from "@/components/ModelPicker";
import { ThemeMenu } from "@/components/ThemeMenu";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { GITHUB_REPO_URL, TOUR_LABELS } from "@/lib/first-run-tour";
import { cn } from "@/lib/utils";
import { Hint, StatusDot, type DotTone } from "@/components/chrome";
import type { SessionMeta } from "../state/session-reducer";
import type { ConnectionStatus } from "../hooks/use-session-events";
import type { HeaderStatus, HeaderStatusTone } from "../state/agent-status";
import { PERMISSIONS_TOGGLE_ATTR } from "./permission-drawer";

/**
 * Slim session header: back / id + connection + status
 * pill (D6) / workspace, then the action cluster — model picker, New,
 * Fork, Context, Permissions. No composer (replies go through the canvas)
 * and no stop controls — those live in the Activity panel.
 */

export interface SessionHeaderProps {
  sessionId: string;
  meta: SessionMeta;
  connectionStatus: ConnectionStatus;
  /** Main-agent status pill (Idle / Working / Stopped / Error). */
  status: HeaderStatus;
  /** Sessions sidebar (left) open → toggle at the header's far left. */
  sessionsOpen: boolean;
  onToggleSessions: () => void;
  /** Activity panel (right) open → toggle at the header's far right. */
  activityOpen: boolean;
  onToggleActivity: () => void;
  onOpenWorkspace: () => void;
  onModelChange: (pick: ModelPick) => void;
  onNewSession: () => void;
  onFork: () => void;
  /** Opens / closes the Permissions drawer. */
  onTogglePermissions: () => void;
  /** Opens the Context drawer (/context usage of the main agent). */
  onOpenContext: () => void;
  /** Help menu: "Replay tour" (from step 1) and "Ask how it works" (tour's Ask step). */
  onReplayTour: () => void;
  onAskHowItWorks: () => void;
  /** Help menu: "Report a problem or idea" (sends REPORT_PROBLEM_PROMPT to the main agent). */
  onReportProblem: () => void;
}

/**
 * Help menu (CircleHelp): replays the first-run tour, asks the agent about
 * web-agent, starts a "report a problem" conversation with it, or opens the
 * public repo.
 */
function HelpMenu({
  onReplayTour,
  onAskHowItWorks,
  onReportProblem,
}: {
  onReplayTour: () => void;
  onAskHowItWorks: () => void;
  onReportProblem: () => void;
}) {
  return (
    <DropdownMenu>
      <Hint label="Help">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            aria-label="Help"
            className="h-8 gap-1.5 px-2 text-[13px] text-muted-foreground hover:text-foreground xl:px-2.5"
          >
            <CircleHelp className="size-4" />
            <span className="hidden xl:inline">Help</span>
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem onSelect={onReplayTour}>
          <RotateCcw /> {TOUR_LABELS.replay}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onAskHowItWorks}>
          <MessageCircleQuestion /> {TOUR_LABELS.ask}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onReportProblem}>
          <Bug /> {TOUR_LABELS.report}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <a href={GITHUB_REPO_URL} target="_blank" rel="noreferrer">
            <ExternalLink /> {TOUR_LABELS.github}
          </a>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const STATUS_STYLE: Record<HeaderStatusTone, { pill: string; dot: DotTone }> = {
  idle: { pill: "border-border bg-muted/60 text-muted-foreground", dot: "idle" },
  working: { pill: "border-blue-400/30 bg-blue-500/10 text-blue-200", dot: "working" },
  stopped: { pill: "border-border bg-muted/60 text-muted-foreground", dot: "stopped" },
  error: { pill: "border-red-400/30 bg-red-500/10 text-red-200", dot: "error" },
};

function StatusPill({ status, detail }: { status: HeaderStatus; detail?: string }) {
  const s = STATUS_STYLE[status.tone];
  return (
    <Hint label={detail || status.label}>
      <span
        tabIndex={0}
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50",
          s.pill
        )}
      >
        <StatusDot tone={s.dot} pulse={status.tone === "working"} />
        {status.label}
      </span>
    </Hint>
  );
}

const CONNECTION: Record<ConnectionStatus, { tone: DotTone; label: string }> = {
  connected: { tone: "success", label: "Live updates connected" },
  connecting: { tone: "approval", label: "Connecting to the session…" },
  disconnected: { tone: "error", label: "Disconnected: reconnecting every 3s" },
};

/** Connection: a quiet dot while connected; a labelled badge otherwise. */
function ConnectionIndicator({ status }: { status: ConnectionStatus }) {
  const c = CONNECTION[status];
  return (
    <Hint label={c.label}>
      <span
        tabIndex={0}
        aria-label={`Connection: ${status}`}
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-1.5 text-[11px] font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
          status === "connecting" && "border border-amber-400/30 bg-amber-500/10 px-2.5 text-amber-200",
          status === "disconnected" && "border border-red-400/30 bg-red-500/10 px-2.5 text-red-200"
        )}
      >
        <StatusDot tone={c.tone} pulse={status === "connecting"} />
        {status === "connected" ? null : status}
      </span>
    </Hint>
  );
}

/** Header tool button: icon always, label from xl up (icon-only + tooltip below). */
const PERMISSION_MODE_LABELS: Record<string, string> = {
  default: "Ask",
  acceptEdits: "Edits",
  plan: "Plan",
  auto: "Auto",
  bypassPermissions: "Bypass",
};

/**
 * One word for the Permissions button: the mode in effect (short name),
 * any other mode as reported, "Permissions" when none is known yet.
 */
export function permissionModeLabel(mode: string | undefined): string {
  if (!mode) return "Permissions";
  return PERMISSION_MODE_LABELS[mode] ?? mode;
}

function ToolButton({
  icon: Icon,
  label,
  hint,
  className,
  ...props
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  hint: string;
} & React.ComponentProps<typeof Button>) {
  return (
    <Hint label={hint}>
      <Button
        variant="ghost"
        size="sm"
        aria-label={label}
        className={cn("h-8 gap-1.5 px-2 text-[13px] text-muted-foreground hover:text-foreground xl:px-2.5", className)}
        {...props}
      >
        <Icon className="size-4" />
        <span className="hidden xl:inline">{label}</span>
      </Button>
    </Hint>
  );
}

function PanelToggle({
  open,
  side,
  onClick,
  name,
  shortcut,
  tourId,
}: {
  open: boolean;
  side: "left" | "right";
  onClick: () => void;
  name: string;
  shortcut?: string;
  /** data-tour anchor for the first-run tour. */
  tourId?: string;
}) {
  const Icon = side === "left" ? (open ? PanelLeftClose : PanelLeftOpen) : open ? PanelRightClose : PanelRightOpen;
  const label = `${open ? "Hide" : "Show"} ${name}`;
  return (
    <Hint label={label} shortcut={shortcut}>
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={onClick}
        aria-label={label}
        aria-pressed={open}
        data-tour={tourId}
        className={cn("text-muted-foreground hover:text-foreground", open && "bg-accent/60 text-foreground")}
      >
        <Icon className="size-4" />
      </Button>
    </Hint>
  );
}

export function SessionHeader({
  sessionId,
  meta,
  connectionStatus,
  status,
  sessionsOpen,
  onToggleSessions,
  activityOpen,
  onToggleActivity,
  onOpenWorkspace,
  onModelChange,
  onNewSession,
  onFork,
  onTogglePermissions,
  onOpenContext,
  onReplayTour,
  onAskHowItWorks,
  onReportProblem,
}: SessionHeaderProps) {
  const router = useRouter();
  const hasFolder = !!meta.workspacePath && meta.workspacePath !== "...";
  const folderParts = hasFolder ? meta.workspacePath.split(/[\\/]/).filter(Boolean) : [];
  const folderName = folderParts.at(-1) ?? "workspace";
  const folderParent = folderParts.length > 1 ? folderParts.at(-2) : undefined;

  return (
    <header data-tour="header" className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b bg-background px-2.5 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <PanelToggle open={sessionsOpen} side="left" onClick={onToggleSessions} name="sessions" shortcut="Ctrl B" tourId="sessions-toggle" />
        <Separator orientation="vertical" className="mx-0.5 !h-5" />

        <Hint label={hasFolder ? `${meta.workspacePath}: open in file explorer` : "Open the workspace folder"}>
          <button
            onClick={onOpenWorkspace}
            className="group flex h-8 min-w-0 max-w-[260px] items-center gap-2 rounded-md px-2 text-left outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <FolderOpen className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" />
            <span className="min-w-0 truncate text-[13px]">
              {folderParent ? <span className="text-muted-foreground">{folderParent}/</span> : null}
              <span className="font-semibold">{folderName}</span>
            </span>
          </button>
        </Hint>

        <Hint label={`Session ${sessionId}`}>
          <span
            tabIndex={0}
            className="hidden max-w-[150px] truncate rounded px-1 font-mono text-[11px] text-muted-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 xl:inline"
          >
            {sessionId.slice(0, 18)}
          </span>
        </Hint>
        <ConnectionIndicator status={connectionStatus} />
        <StatusPill status={status} detail={meta.actionMessage} />
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {/* Model + effort (Claude Code's own list — same picker as the start screen) */}
        <ModelPicker
          value={{ model: meta.model, effort: meta.effort }}
          onChange={onModelChange}
          size="sm"
          scope={{ session: sessionId }}
        />
        {/* Canvas theme (fixed after the first message) + app theme (live). */}
        <ThemeMenu sessionId={sessionId} />

        <div className="flex items-center">
          <ToolButton icon={Plus} label="New" hint="New session" onClick={onNewSession} />
          <ToolButton icon={GitBranch} label="Fork" hint="Fork this session (SDK forkSession)" onClick={onFork} />
          <ToolButton icon={Gauge} label="Context" hint="Context window usage (/context)" onClick={onOpenContext} />
          {/* The button's label is the mode Claude Code reports for the latest
              query (else the chosen one); "Permissions" before any is known. */}
          <ToolButton
            icon={Shield}
            label={permissionModeLabel(meta.permissionMode)}
            hint={
              meta.permissionMode
                ? `Permissions · mode in effect: ${meta.permissionMode}`
                : "Permissions (Allow / Ask / Deny)"
            }
            aria-label={
              meta.permissionMode ? `Permissions: ${permissionModeLabel(meta.permissionMode)}` : "Permissions"
            }
            data-testid="header-permission-mode"
            onClick={onTogglePermissions}
            {...{ [PERMISSIONS_TOGGLE_ATTR]: "" }}
          />
          <ToolButton
            icon={Settings}
            label="Settings"
            hint="Settings: API key, models, defaults"
            data-testid="header-settings"
            onClick={() => router.push(settingsHref(`/session/${sessionId}`))}
          />
          <HelpMenu onReplayTour={onReplayTour} onAskHowItWorks={onAskHowItWorks} onReportProblem={onReportProblem} />
        </div>

        <Separator orientation="vertical" className="mx-0.5 !h-5" />
        <PanelToggle
          open={activityOpen}
          side="right"
          onClick={onToggleActivity}
          name="activity"
          shortcut="Ctrl Alt B"
          tourId="activity-toggle"
        />
      </div>
    </header>
  );
}
