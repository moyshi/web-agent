"use client";

import React, { useState } from "react";
import { Loader2, Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CONNECTION_FIELD_INFO, settingsHref } from "@/lib/connection-labels";
import type { ConnectionKey } from "@/agent/connection";

const FIELDS: { key: ConnectionKey; secret: boolean }[] = [
  { key: "ANTHROPIC_API_KEY", secret: true },
  { key: "ANTHROPIC_BASE_URL", secret: false },
  { key: "ANTHROPIC_AUTH_TOKEN", secret: true },
];

/**
 * The auth screen's inline connection form: API key, base URL, gateway
 * token → saved in the User level's settings.json `env` block (PATCH
 * /api/settings?level=user), then `onSaved` re-runs the auth check. Empty
 * fields are left as they are. A Project / Local settings.json env entry
 * still wins over these, as in Claude Code.
 */
export function ConnectionQuickForm({ onSaved, busy }: { onSaved: () => Promise<void> | void; busy?: boolean }) {
  const [values, setValues] = useState<Partial<Record<ConnectionKey, string>>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const patch = Object.fromEntries(Object.entries(values).filter(([, v]) => v && v.trim()));
  const canSave = Object.keys(patch).length > 0 && !saving && !busy;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/settings?level=user", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ connection: patch }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setValues({});
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={save} data-testid="auth-connection-form" className="w-full space-y-3 text-left">
      {FIELDS.map(({ key, secret }) => {
        const info = CONNECTION_FIELD_INFO[key];
        return (
          <div key={key} className="space-y-1.5">
            <Label htmlFor={`quick-${key}`} className="text-xs text-muted-foreground">
              {info.label} <span className="font-mono text-[11px] opacity-70">{key}</span>
            </Label>
            <Input
              id={`quick-${key}`}
              type={secret ? "password" : "url"}
              autoComplete="off"
              spellCheck={false}
              placeholder={info.placeholder}
              value={values[key] ?? ""}
              onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))}
            />
          </div>
        );
      })}
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex items-center justify-between gap-2 pt-1">
        <Button variant="ghost" size="sm" asChild>
          <a href={settingsHref()}>
            <Settings /> All settings
          </a>
        </Button>
        <Button type="submit" disabled={!canSave}>
          {saving || busy ? <Loader2 className="animate-spin" /> : null} Save &amp; check
        </Button>
      </div>
    </form>
  );
}
