"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Loader2, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConnectionQuickForm } from "@/components/ConnectionQuickForm";

/**
 * The gate's one state. `rechecking` lives on the screens that offer
 * Recheck (a refused / failed check stays on screen while it re-probes).
 */
type Gate =
  | { kind: "checking" | "allowed" }
  | { kind: "refused"; title: string; hint: string; rechecking?: boolean }
  | { kind: "error"; message: string; rechecking?: boolean };

/**
 * The auth check (src/agent/auth.ts), shown over the session view. Launch
 * no longer waits for it (the probe takes ~740 ms): the session page asks
 * GET /api/auth once on mount — cached or already in flight server-side,
 * warmed by POST /api/sessions "new" — and covers the page only when the
 * app may not run (refused) or the check failed (error, never treated as
 * allowed). Recheck re-probes with ?fresh=1 (after setting a key).
 * Refused: the API key / base URL / gateway token fields are inline; Save &
 * check stores them in the User settings.json env (which drops the cached verdict)
 * and re-probes.
 */
export function AuthGate({ sessionId, onAllowed }: { sessionId?: string; onAllowed?: () => void } = {}) {
  const [gate, setGateState] = useState<Gate>({ kind: "checking" });
  const onAllowedRef = useRef(onAllowed);
  onAllowedRef.current = onAllowed;
  useEffect(() => {
    if (gate.kind === "allowed") onAllowedRef.current?.();
  }, [gate.kind]);
  /** Check sequence: only the newest check's answer is applied. */
  const seqRef = useRef(0);

  const check = useCallback(async (fresh: boolean) => {
    const seq = ++seqRef.current;
    const setGate = (next: Gate) => {
      if (seq === seqRef.current) setGateState(next);
    };
    try {
      // The session's folder: its project / local settings.json env count.
      const params = new URLSearchParams(sessionId ? { session: sessionId } : {});
      if (fresh) params.set("fresh", "1");
      const query = params.toString();
      const res = await fetch(query ? `/api/auth?${query}` : "/api/auth");
      const auth = (await res.json().catch(() => ({}))) as {
        allowed?: boolean;
        title?: string;
        hint?: string;
        error?: string;
      };
      if (!res.ok) {
        setGate({ kind: "error", message: `Auth check failed: ${auth.error || `HTTP ${res.status}`}` });
      } else if (auth.allowed !== true) {
        setGate({ kind: "refused", title: auth.title ?? "Not signed in", hint: auth.hint ?? "" });
      } else {
        setGate({ kind: "allowed" });
      }
    } catch (err) {
      setGate({ kind: "error", message: `Auth check failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }, [sessionId]);

  useEffect(() => {
    void check(false);
  }, [check]);

  const recheck = useCallback(async () => {
    setGateState((g) => (g.kind === "refused" || g.kind === "error" ? { ...g, rechecking: true } : g));
    await check(true); // its answer replaces the gate, rechecking included
  }, [check]);

  // Checking: the session view stays usable — a turn sent meanwhile is still
  // refused server-side when no API key is set.
  if (gate.kind === "checking" || gate.kind === "allowed") return null;

  const refused = gate.kind === "refused";
  const rechecking = "rechecking" in gate && gate.rechecking === true;
  return (
    <div className="fixed inset-0 z-50 flex overflow-y-auto bg-background p-6">
      {/* Soft brand glow behind the center column (as on the launch page), clipped. */}
      <div aria-hidden className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute left-1/2 top-1/2 size-[560px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary/10 blur-3xl" />
      </div>
      <div
        data-testid={refused ? "not-logged-in" : "auth-check-failed"}
        className="relative m-auto flex w-full max-w-md flex-col items-center gap-5 text-center animate-in fade-in-0 zoom-in-95 duration-300"
      >
        <div
          className={
            refused
              ? "grid size-12 place-items-center rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-300"
              : "grid size-12 place-items-center rounded-xl border border-destructive/30 bg-destructive/10 text-red-400"
          }
        >
          <AlertCircle className="size-5" />
        </div>
        <div className="space-y-1.5">
          <h1 className="text-base font-semibold tracking-tight">
            {refused ? gate.title : "Couldn’t check the login"}
          </h1>
          <p className="text-sm text-muted-foreground">
            {refused ? gate.hint : "The server answered with an error."}
          </p>
        </div>
        {gate.kind === "error" && (
          <pre className="scrollbar-thin max-h-40 w-full overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-card px-4 py-3 text-left font-mono text-xs text-muted-foreground">
            {gate.message}
          </pre>
        )}
        {refused ? (
          <>
            {/* No key found: paste one here instead of restarting with an env var. */}
            <ConnectionQuickForm onSaved={recheck} busy={rechecking} />
            <Button variant="outline" size="sm" onClick={() => void recheck()} disabled={rechecking}>
              {rechecking ? <Loader2 className="animate-spin" /> : <RotateCw />} Recheck
            </Button>
          </>
        ) : (
          <Button onClick={() => void recheck()} disabled={rechecking}>
            {rechecking ? <Loader2 className="animate-spin" /> : <RotateCw />} Try again
          </Button>
        )}
      </div>
    </div>
  );
}
