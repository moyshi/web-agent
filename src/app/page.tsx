"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, Loader2, RotateCw, Settings, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * App start: no welcome screen — straight into a new session in the current
 * folder (the launch folder, or the last one a session was started in while
 * this process runs) with the remembered model/effort (no model keys → the
 * server uses the remembered pick). Past sessions are in the session page's
 * sidebar. The auth check is not awaited here (its probe takes ~740 ms):
 * POST /api/sessions warms it and the session page shows a refusal (no API
 * key, or only a Claude subscription) in its AuthGate. Errors are shown,
 * never swallowed.
 */
export default function LaunchPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  // Dev StrictMode runs effects twice — start exactly one session.
  const started = useRef(false);

  const start = useCallback(async () => {
    setError(null);
    try {
      const prefsRes = await fetch("/api/prefs");
      const prefs = (await prefsRes.json().catch(() => ({}))) as { lastWorkspacePath?: string | null; error?: string };
      if (!prefsRes.ok) throw new Error(prefs.error || `Prefs failed (HTTP ${prefsRes.status})`);

      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "new",
          ...(prefs.lastWorkspacePath ? { workspacePath: prefs.lastWorkspacePath } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { session?: { sessionId?: string }; error?: string };
      if (!res.ok || !data.session?.sessionId) throw new Error(data.error || `Failed to start a session (HTTP ${res.status})`);
      router.replace(`/session/${data.session.sessionId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [router]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void start();
  }, [start]);

  return (
    <div className="relative flex min-h-screen flex-1 items-center justify-center overflow-hidden bg-background p-6">
      {/* Soft brand glow behind the center column. */}
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-1/2 size-[560px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary/10 blur-3xl"
      />
      {error ? (
        <div className="relative flex w-full max-w-md flex-col items-center gap-5 text-center animate-in fade-in-0 zoom-in-95 duration-300">
          <div className="grid size-12 place-items-center rounded-xl border border-destructive/30 bg-destructive/10 text-red-400">
            <AlertCircle className="size-5" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-base font-semibold tracking-tight">Couldn&apos;t start a session</h1>
            <p className="text-sm text-muted-foreground">The server answered with an error. Nothing was started.</p>
          </div>
          <pre className="scrollbar-thin max-h-40 w-full overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-card px-4 py-3 text-left font-mono text-xs text-muted-foreground">
            {error}
          </pre>
          <div className="flex gap-2">
            <Button onClick={() => void start()}>
              <RotateCw /> Try again
            </Button>
            <Button variant="outline" asChild>
              <a href="/settings">
                <Settings /> Settings
              </a>
            </Button>
          </div>
        </div>
      ) : (
        <div className="relative flex flex-col items-center gap-5 text-center animate-in fade-in-0 duration-500">
          <div className="grid size-12 place-items-center rounded-xl bg-primary text-primary-foreground shadow-lg shadow-primary/25">
            <Sparkles className="size-5" />
          </div>
          <div className="space-y-1.5">
            <h1 className="flex items-center justify-center gap-2 text-base font-semibold tracking-tight">
              <Loader2 className="size-4 animate-spin text-muted-foreground" /> Starting a new session…
            </h1>
            <p className="text-sm text-muted-foreground">Opening the current folder with your remembered model.</p>
          </div>
          <Button variant="ghost" size="sm" asChild className="text-muted-foreground hover:text-foreground">
            <a href="/settings">
              <Settings /> Settings
            </a>
          </Button>
        </div>
      )}
    </div>
  );
}
