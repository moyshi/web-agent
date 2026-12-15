"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  FileJson,
  FolderGit2,
  FolderOpen,
  Laptop,
  Loader2,
  Plug,
  Plus,
  RotateCw,
  Save,
  SlidersHorizontal,
  Sparkles,
  User,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ModelPicker, type ModelPick } from "@/components/ModelPicker";
import {
  CONNECTION_FIELD_INFO,
  LEVEL_LABELS,
  folderName,
  isBackPath,
  sessionIdOfPath,
  sourceLabel,
} from "@/lib/connection-labels";
import { cn } from "@/lib/utils";
import type { ConnectionField, ConnectionKey } from "@/agent/connection";
import type { SettingsLevel } from "@/agent/settings-levels";

/** One level's file, as GET /api/settings answers it. */
interface LevelState {
  path: string;
  exists: boolean;
  model: ModelPick;
  defaultMode?: string;
  /** This file's connection values (secrets masked). */
  connection: Partial<Record<ConnectionKey, string>>;
  /** Project: its file is usually committed (keys belong in Local). */
  warning?: string;
  /** The file does not parse: fields are read-only until fixed in the editor. */
  error?: string;
}

/** GET /api/settings. */
interface SettingsState {
  project: { folder: string; fromSession: boolean };
  levels: Record<SettingsLevel, LevelState>;
  connection: ConnectionField[];
  envModel?: string;
  customModels: string[];
  sessionTheme: string | null;
  themes: { id: string; name: string; description: string }[];
  autoOpen: boolean;
}

const NOT_SET = "__not_set__";

const PERMISSION_MODES: { value: string; label: string }[] = [
  { value: "default", label: "Ask (default)" },
  { value: "acceptEdits", label: "Accept edits" },
  { value: "plan", label: "Plan" },
  { value: "auto", label: "Auto" },
  { value: "dontAsk", label: "Don't ask" },
  { value: "bypassPermissions", label: "Bypass permissions" },
];

const LEVELS: { id: SettingsLevel; icon: React.ComponentType<{ className?: string }>; blurb: string }[] = [
  { id: "user", icon: User, blurb: "For you, in every project. Also this app's own settings (models, theme, Activity)." },
  { id: "project", icon: FolderGit2, blurb: "For everyone on this project (usually committed to git). Beats User." },
  { id: "local", icon: Laptop, blurb: "For you in this project only (keep it out of git). Beats Project and User." },
];

function isLevel(value: string | null): value is SettingsLevel {
  return LEVELS.some((l) => l.id === value);
}

/** `query` = which project: "session=<id>" (that session's folder) or "" (the start screen's). */
function withQuery(base: string, query: string, extra?: string): string {
  const parts = [extra, query].filter(Boolean).join("&");
  return parts ? `${base}?${parts}` : base;
}

async function patchSettings(body: Record<string, unknown>, level: SettingsLevel, query: string): Promise<SettingsState> {
  const res = await fetch(withQuery("/api/settings", query, `level=${level}`), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as SettingsState & { error?: string };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Settings, in Claude Code's levels (scopes), each one settings.json:
 * - User (~/.claude/settings.json), also the app-wide settings (custom
 *   models, theme, Activity Auto open: web-agent's prefs.json);
 * - Project / Local (<project>/.claude/settings[.local].json).
 * Each level has the connection (its `env` block), model + effort,
 * permission mode and the file's editor. The project is the current one:
 * the session Settings was opened from (?from=/session/<id>), else the
 * start screen's folder; shown, not changeable here. `?level=` stays in the
 * URL. Every change saves at once except the connection fields and the
 * JSON editor, which have their own Save.
 */
export default function SettingsPage() {
  const [state, setState] = useState<SettingsState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [back, setBack] = useState("/");
  const [level, setLevelState] = useState<SettingsLevel>("user");
  /** null until the URL was read. */
  const [query, setQuery] = useState<string | null>(null);

  const load = useCallback(async (q: string) => {
    setLoadError(null);
    try {
      const res = await fetch(withQuery("/api/settings", q));
      const data = (await res.json().catch(() => ({}))) as SettingsState & { error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setState(data);
    } catch (err) {
      setLoadError(errorText(err));
    }
  }, []);

  const setLevel = (next: SettingsLevel) => {
    setLevelState(next);
    const url = new URL(window.location.href);
    url.searchParams.set("level", next);
    window.history.replaceState(null, "", url.toString());
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const from = params.get("from");
    if (isBackPath(from)) setBack(from);
    const lvl = params.get("level");
    if (isLevel(lvl)) setLevelState(lvl);
    const session = sessionIdOfPath(from);
    const q = session ? `session=${encodeURIComponent(session)}` : "";
    setQuery(q);
    void load(q);
  }, [load]);

  const reload = useCallback(() => load(query ?? ""), [load, query]);
  const levelInfo = LEVELS.find((l) => l.id === level)!;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <header className="flex shrink-0 items-center gap-3 border-b px-4 py-3 sm:px-6">
        <Button variant="ghost" size="sm" asChild className="text-muted-foreground hover:text-foreground">
          <a href={back} aria-label="Back">
            <ArrowLeft /> Back
          </a>
        </Button>
        <div className="min-w-0">
          <h1 className="text-lg font-semibold tracking-tight">Settings</h1>
          <p className="truncate text-sm text-muted-foreground">
            Changes apply to new turns and new sessions, no restart needed.
          </p>
        </div>
      </header>

      <main className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl space-y-10 px-4 py-6 sm:px-6">
          {loadError ? (
            <div className="flex flex-col items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 p-4">
              <p className="flex items-center gap-2 text-sm text-red-300">
                <AlertCircle className="size-4" /> Couldn&apos;t load settings: {loadError}
              </p>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => void reload()}>
                  <RotateCw /> Try again
                </Button>
                {query && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      // e.g. the session is gone: fall back to the start screen's folder.
                      setQuery("");
                      void load("");
                    }}
                  >
                    Use the start screen&apos;s folder
                  </Button>
                )}
              </div>
            </div>
          ) : !state || query === null ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Loading settings…
            </p>
          ) : (
            <>
              <div className="space-y-3">
                <LevelSwitcher level={level} onLevel={setLevel} state={state} />
                <p className="text-sm text-muted-foreground" data-testid="level-blurb">
                  {levelInfo.blurb}
                </p>
                {/* User settings are not per project: the project box is for Project / Local only. */}
                {level !== "user" && <ProjectBar project={state.project} />}
                {state.levels[level].warning && (
                  <p
                    data-testid="project-warning"
                    className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200"
                  >
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" /> {state.levels[level].warning}
                  </p>
                )}
                {state.levels[level].error && (
                  <p className="flex items-start gap-2 text-sm text-destructive">
                    <AlertCircle className="mt-0.5 size-4 shrink-0" /> This file can&apos;t be read (
                    {state.levels[level].error}). Fix it in the editor below; the other fields won&apos;t write it
                    until then.
                  </p>
                )}
              </div>
              <ConnectionSection key={`conn-${level}`} level={level} state={state} query={query} onState={setState} />
              <LevelDefaultsSection level={level} state={state} query={query} onState={setState} />
              {level === "user" && (
                <>
                  <CustomModelsSection state={state} query={query} onState={setState} />
                  <AppDefaultsSection state={state} query={query} onState={setState} />
                </>
              )}
              <SettingsJsonSection
                // Reloads the file when a field above changed it (else its next Save would be a 409).
                key={`${level}\n${state.project.folder}\n${JSON.stringify(state.levels[level])}`}
                level={level}
                query={query}
                path={state.levels[level].path}
                onSaved={reload}
              />
            </>
          )}
        </div>
      </main>
    </div>
  );
}

function Section({
  icon: Icon,
  title,
  description,
  children,
  id,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  description: React.ReactNode;
  children: React.ReactNode;
  id: string;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="space-y-4">
      <div className="space-y-1">
        <h2 id={`${id}-title`} className="flex items-center gap-2 text-base font-semibold tracking-tight">
          <Icon className="size-4 text-muted-foreground" /> {title}
        </h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </section>
  );
}

// ---------------------------------------------------------------- levels

/** The three levels as one segmented row; each shows its file on hover. */
function LevelSwitcher({
  level,
  onLevel,
  state,
}: {
  level: SettingsLevel;
  onLevel: (l: SettingsLevel) => void;
  state: SettingsState;
}) {
  return (
    <div role="tablist" aria-label="Settings level" className="grid grid-cols-3 gap-1 rounded-lg border bg-card p-1">
      {LEVELS.map((l) => {
        const Icon = l.icon;
        const active = l.id === level;
        return (
          <button
            key={l.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-testid={`level-${l.id}`}
            title={state.levels[l.id].path}
            onClick={() => onLevel(l.id)}
            className={cn(
              "flex items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors",
              active ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"
            )}
          >
            <Icon className="size-4" /> {LEVEL_LABELS[l.id]}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The current project (read-only): Project / Local are its files, and
 * which connection value wins is for sessions in it.
 */
function ProjectBar({ project }: { project: SettingsState["project"] }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border bg-card px-4 py-3" data-testid="settings-project">
      <FolderOpen className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="text-xs text-muted-foreground">
          Project {project.fromSession ? "(this session's folder)" : "(the start screen's folder)"}
        </p>
        <p className="text-sm font-medium">{folderName(project.folder)}</p>
        <p className="break-all font-mono text-xs text-muted-foreground" title={project.folder}>
          {project.folder}
        </p>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ connection

type TestResult =
  | { kind: "checking" }
  | { kind: "ok"; auth?: string }
  | { kind: "refused"; title: string; hint: string }
  | { kind: "error"; message: string };

/**
 * One level's connection values: its settings.json `env` block. Which
 * value wins (local > project > user > env var, as in Claude Code) is
 * shown per key for the current project.
 */
function ConnectionSection({
  level,
  state,
  query,
  onState,
}: {
  level: SettingsLevel;
  state: SettingsState;
  query: string;
  onState: (s: SettingsState) => void;
}) {
  const [drafts, setDrafts] = useState<Partial<Record<ConnectionKey, string>>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);
  const levelState = state.levels[level];
  const fileName = level === "local" ? "settings.local.json" : "settings.json";

  const patch = Object.fromEntries(Object.entries(drafts).filter(([, v]) => v && v.trim()));
  const dirty = Object.keys(patch).length > 0;

  const runTest = async () => {
    setTest({ kind: "checking" });
    try {
      const res = await fetch(withQuery("/api/auth", query, "fresh=1"));
      const data = (await res.json().catch(() => ({}))) as {
        allowed?: boolean;
        auth?: string;
        title?: string;
        hint?: string;
        error?: string;
      };
      if (!res.ok) setTest({ kind: "error", message: data.error || `HTTP ${res.status}` });
      else if (data.allowed) setTest({ kind: "ok", auth: data.auth });
      else setTest({ kind: "refused", title: data.title ?? "Not allowed", hint: data.hint ?? "" });
    } catch (err) {
      setTest({ kind: "error", message: errorText(err) });
    }
  };

  const save = async (connection: Record<string, string | null>) => {
    setSaving(true);
    setError(null);
    try {
      onState(await patchSettings({ connection }, level, query));
      setDrafts({});
      await runTest();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Section
      id="connection"
      icon={Plug}
      title="Connection"
      description={
        <>
          Saved in the <code className="text-xs">env</code> block of the {LEVEL_LABELS[level]} {fileName}, as in
          Claude Code. Local beats Project, Project beats User, and any of them beats an env var set before web-agent
          started.
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty) void save(patch);
        }}
      >
        {state.connection.map((f) => (
          <ConnectionRow
            key={f.key}
            field={f}
            level={level}
            here={levelState.connection[f.key]}
            draft={drafts[f.key] ?? ""}
            onDraft={(v) => setDrafts((d) => ({ ...d, [f.key]: v }))}
            onClear={() => void save({ [f.key]: null })}
            disabled={saving || !!levelState.error}
          />
        ))}
        {error && <p className="text-sm text-destructive">{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" disabled={!dirty || saving || !!levelState.error}>
            {saving ? <Loader2 className="animate-spin" /> : <Save />} Save to {LEVEL_LABELS[level]}
          </Button>
          <Button type="button" variant="outline" onClick={() => void runTest()} disabled={test?.kind === "checking"}>
            {test?.kind === "checking" ? <Loader2 className="animate-spin" /> : <RotateCw />} Test connection
          </Button>
          {test && test.kind !== "checking" && <TestLine result={test} />}
        </div>
      </form>
    </Section>
  );
}

function TestLine({ result }: { result: TestResult }) {
  if (result.kind === "ok") {
    return (
      <span data-testid="connection-test" className="flex items-center gap-1.5 text-sm text-emerald-300">
        <CheckCircle2 className="size-4" /> Connected{result.auth === "cloud" ? " (cloud provider)" : ""}
      </span>
    );
  }
  if (result.kind === "checking") return null;
  const text = result.kind === "refused" ? `${result.title}. ${result.hint}` : `Check failed: ${result.message}`;
  return (
    <span data-testid="connection-test" className="flex items-start gap-1.5 text-sm text-amber-300">
      <AlertCircle className="mt-0.5 size-4 shrink-0" /> {text}
    </span>
  );
}

function ConnectionRow({
  field,
  level,
  here,
  draft,
  onDraft,
  onClear,
  disabled,
}: {
  field: ConnectionField;
  level: SettingsLevel;
  /** This level's value (masked), if any. */
  here?: string;
  draft: string;
  onDraft: (v: string) => void;
  onClear: () => void;
  disabled: boolean;
}) {
  const info = CONNECTION_FIELD_INFO[field.key];
  const source = `settings:${level}` as const;
  const winner = field.values[0];
  const others = field.values.filter((v) => v.source !== source);
  const id = `conn-${field.key}`;
  return (
    <div className="space-y-2 rounded-lg border bg-card p-4" data-testid={`connection-${field.key}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label htmlFor={id} className="gap-2">
          {info.label} <span className="font-mono text-xs text-muted-foreground">{field.key}</span>
        </Label>
        {!winner ? (
          <Badge variant="outline">not set</Badge>
        ) : winner.source === source ? (
          <Badge variant="secondary" data-testid={`winner-${field.key}`} title={winner.file}>
            in use: this level
          </Badge>
        ) : (
          <Badge variant="outline" data-testid={`winner-${field.key}`} title={winner.file}>
            in use: {sourceLabel(winner)}
          </Badge>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{info.hint}</p>
      <p className="text-sm">
        {here ? (
          <>
            <span className="font-mono text-xs">{here}</span>
            <span className="text-xs text-muted-foreground">
              {" "}
              on {LEVEL_LABELS[level]}
              {winner && winner.source !== source ? ` (overridden by ${sourceLabel(winner)})` : ""}
            </span>
          </>
        ) : (
          <span className="text-xs text-muted-foreground">Not set on {LEVEL_LABELS[level]}.</span>
        )}
      </p>
      {others.length > 0 && (
        <ul className="space-y-1 text-muted-foreground">
          {others.map((v) => (
            <li key={v.source} className="flex flex-wrap items-center gap-2 text-xs" title={v.file}>
              <span className="font-mono">{v.display}</span>
              <span>
                from {sourceLabel(v)}
                {v.source === winner?.source ? " (wins)" : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Input
          id={id}
          type={field.secret ? "password" : "url"}
          autoComplete="off"
          spellCheck={false}
          placeholder={here ? `Paste a new value to replace it on ${LEVEL_LABELS[level]}` : info.placeholder}
          value={draft}
          onChange={(e) => onDraft(e.target.value)}
          disabled={disabled}
        />
        {here && (
          <Button type="button" variant="outline" onClick={onClear} disabled={disabled}>
            Clear
          </Button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------- models

/** Saves a PATCH for a section: busy + error state, the new page state on success. */
function usePatch(level: SettingsLevel, query: string, onState: (s: SettingsState) => void) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      onState(await patchSettings(body, level, query));
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { run, error, busy };
}

/** Each level: `model`, `effortLevel` and `permissions.defaultMode` of its file, as fields. */
function LevelDefaultsSection({
  level,
  state,
  query,
  onState,
}: {
  level: SettingsLevel;
  state: SettingsState;
  query: string;
  onState: (s: SettingsState) => void;
}) {
  const { run, error } = usePatch(level, query, onState);
  const levelState = state.levels[level];
  const session = new URLSearchParams(query).get("session") ?? undefined;
  // The picker loads /api/models once: remount it when the custom list or level changes.
  const pickerKey = `${level}\n${state.customModels.join("\n")}`;

  return (
    <Section
      id="level-defaults"
      icon={Sparkles}
      title="Model and permissions"
      description={
        <>
          Claude Code&apos;s <code className="text-xs">model</code>, <code className="text-xs">effortLevel</code> and{" "}
          <code className="text-xs">permissions.defaultMode</code> in this level&apos;s file.
          {level === "user" ? " A Project or Local file can set them too, and wins." : " Default / Not set = a lower level decides."}
        </>
      }
    >
      <div className="divide-y rounded-lg border bg-card">
        <Row label="Model" hint="The model + effort new sessions start with.">
          {levelState.error ? (
            <span className="text-xs text-destructive">file can&apos;t be read</span>
          ) : (
            <div className="flex w-full max-w-xs">
              <ModelPicker
                key={pickerKey}
                value={levelState.model}
                onChange={(pick) => void run({ model: pick })}
                scope={session ? { session } : undefined}
              />
            </div>
          )}
        </Row>
        {state.envModel && (
          <p className="px-4 py-3 text-xs text-amber-300">
            The env var ANTHROPIC_MODEL ({state.envModel}) overrides the model for new sessions.
          </p>
        )}
        <Row label="Permission mode" hint="Used when a session picks none in its Permissions drawer.">
          {levelState.error ? (
            <span className="text-xs text-destructive">file can&apos;t be read</span>
          ) : (
            <Select
              value={levelState.defaultMode ?? NOT_SET}
              onValueChange={(v) => void run({ defaultMode: v === NOT_SET ? null : v })}
            >
              <SelectTrigger className="w-48" aria-label="Permission mode">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NOT_SET}>Not set</SelectItem>
                {PERMISSION_MODES.map((m) => (
                  <SelectItem key={m.value} value={m.value}>
                    {m.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Row>
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </Section>
  );
}

/** User level: model ids added to the picker (app-wide, web-agent's prefs.json). */
function CustomModelsSection({
  state,
  query,
  onState,
}: {
  state: SettingsState;
  query: string;
  onState: (s: SettingsState) => void;
}) {
  const [adding, setAdding] = useState("");
  const { run, error, busy } = usePatch("user", query, onState);

  return (
    <Section
      id="custom-models"
      icon={Sparkles}
      title="Custom models"
      description={
        <>
          Model ids to add to the picker, e.g. a gateway&apos;s <code className="text-xs">z-ai/glm-5.3</code>. They show
          after Claude Code&apos;s own list. Kept by web-agent, not in settings.json.
        </>
      }
    >
      <div className="space-y-3 rounded-lg border bg-card p-4">
        {state.customModels.length === 0 ? (
          <p className="text-sm text-muted-foreground">None yet.</p>
        ) : (
          <ul className="flex flex-wrap gap-2" data-testid="custom-models">
            {state.customModels.map((id) => (
              <li key={id} className="flex items-center gap-1 rounded-md border bg-background py-1 pl-2.5 pr-1 font-mono text-xs">
                {id}
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-6"
                  aria-label={`Remove ${id}`}
                  disabled={busy}
                  onClick={() => void run({ customModels: { remove: id } })}
                >
                  <X className="size-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <form
          className="flex gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            const id = adding.trim();
            if (id && (await run({ customModels: { add: id } }))) setAdding("");
          }}
        >
          <Input
            id="add-model"
            aria-label="Model id to add"
            placeholder="Model id, e.g. z-ai/glm-5.3"
            spellCheck={false}
            value={adding}
            onChange={(e) => setAdding(e.target.value)}
            disabled={busy}
          />
          <Button type="submit" variant="outline" disabled={busy || !adding.trim()}>
            <Plus /> Add
          </Button>
        </form>
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </Section>
  );
}

// -------------------------------------------------------------------- defaults

/** User level: what new sessions start with in this app (app-wide, web-agent's prefs.json). */
function AppDefaultsSection({
  state,
  query,
  onState,
}: {
  state: SettingsState;
  query: string;
  onState: (s: SettingsState) => void;
}) {
  const { run, error } = usePatch("user", query, onState);

  return (
    <Section
      id="app-defaults"
      icon={SlidersHorizontal}
      title="App"
      description="web-agent's own settings, in every project. A session can still change its theme in the header."
    >
      <div className="divide-y rounded-lg border bg-card">
        <Row label="Theme" hint="The canvas + app theme new sessions start with.">
          <Select value={state.sessionTheme ?? undefined} onValueChange={(v) => void run({ sessionTheme: v })}>
            <SelectTrigger className="w-48" aria-label="Theme">
              <SelectValue placeholder="Studio (default)" />
            </SelectTrigger>
            <SelectContent>
              {state.themes.map((t) => (
                <SelectItem key={t.id} value={t.id}>
                  {t.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Row>
        <Row label="Activity Auto open" hint="Open the Activity panel when you send, close it when the agent is done.">
          <Switch
            checked={state.autoOpen}
            onCheckedChange={(v) => void run({ autoOpen: v })}
            aria-label="Activity Auto open"
          />
        </Row>
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </Section>
  );
}

function Row({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="min-w-0 space-y-0.5">
        <p className="text-sm font-medium">{label}</p>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>
      {children}
    </div>
  );
}

// --------------------------------------------------------------- settings.json

interface SettingsFileText {
  path: string;
  text: string;
  exists: boolean;
  mtimeMs?: number;
  parseError?: string;
}

function liveParseError(text: string): string | null {
  if (!text.trim()) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? null : "settings.json must be a JSON object ({ … })";
  } catch (err) {
    return `Not valid JSON: ${errorText(err)}`;
  }
}

/**
 * One level's settings.json, as text. The file and its .claude folder are
 * created on the first Save only; a file that does not parse is shown and
 * only replaced by a valid save from here.
 */
function SettingsJsonSection({
  level,
  query,
  path,
  onSaved,
}: {
  level: SettingsLevel;
  query: string;
  path: string;
  onSaved: () => Promise<void>;
}) {
  const [file, setFile] = useState<SettingsFileText | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const url = withQuery("/api/settings/claude-json", query, `level=${level}`);
  const fileName = level === "local" ? "settings.local.json" : "settings.json";

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch(url);
      const data = (await res.json().catch(() => ({}))) as SettingsFileText & { error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setFile(data);
      setText(data.exists ? data.text : "{\n}\n");
    } catch (err) {
      setError(errorText(err));
    }
  }, [url]);

  useEffect(() => {
    void load();
  }, [load]);

  const parseError = liveParseError(text);
  const dirty = !!file && text !== (file.exists ? file.text : "{\n}\n");

  const save = async () => {
    if (!file || parseError || !text.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, ...(file.mtimeMs !== undefined ? { mtimeMs: file.mtimeMs } : {}) }),
      });
      const data = (await res.json().catch(() => ({}))) as SettingsFileText & { error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setFile(data);
      setText(data.text);
      setSavedAt(Date.now());
      await onSaved(); // model, permission mode and env badges may have changed
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Section
      id="settings-json"
      icon={FileJson}
      title={`${LEVEL_LABELS[level]} ${fileName}`}
      description={
        <>
          <code className="break-all text-xs" data-testid="settings-json-path">
            {path}
          </code>
          {file && !file.exists ? " does not exist yet: Save creates it." : "."} Saved only when it is a valid JSON
          object.
        </>
      }
    >
      {!file ? (
        error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Loading…
          </p>
        )
      ) : (
        <div className="space-y-3">
          {file.parseError && !dirty && (
            <p className="flex items-start gap-1.5 text-sm text-amber-300">
              <AlertCircle className="mt-0.5 size-4 shrink-0" /> The file on disk does not parse ({file.parseError}).
              Other settings won&apos;t write it until it is fixed here.
            </p>
          )}
          <Textarea
            aria-label="settings.json"
            spellCheck={false}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "s" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void save();
              }
            }}
            aria-invalid={!!parseError}
            className="min-h-72 font-mono text-xs leading-relaxed"
          />
          {parseError && <p className="text-sm text-destructive">{parseError}</p>}
          {error && <p className="text-sm text-destructive">{error}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => void save()} disabled={!dirty || !!parseError || saving}>
              {saving ? <Loader2 className="animate-spin" /> : <Save />} Save {fileName}
            </Button>
            <Button variant="outline" onClick={() => void load()} disabled={saving}>
              <RotateCw /> Reload
            </Button>
            {savedAt && !dirty && <span className="text-sm text-emerald-300">Saved.</span>}
          </div>
        </div>
      )}
    </Section>
  );
}
