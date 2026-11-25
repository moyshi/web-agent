"use client";

/**
 * Header theme menu: the session's theme, pickable until the first message,
 * then fixed (it is part of the agents' system prompt). The theme colours the
 * slides AND the app chrome while this session is open: this component points
 * the layout's app-theme stylesheet at the session (`?theme=classic` in the
 * URL turns it off). Loads /api/themes on mount and on every open, so the
 * lock state and new theme folders show up without a reload. Errors are shown
 * in the menu, never swallowed.
 */

import React, { useCallback, useEffect, useState } from "react";
import { Lock, Palette, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Hint } from "@/components/chrome";

export const APP_THEME_LINK_ID = "app-theme-css";
export const APP_THEME_HREF = "/api/themes/app-css";

interface ThemeSummary {
  id: string;
  name: string;
  description: string;
  source: "builtin" | "user" | "project";
  app: "none" | "same" | "own";
  dir: string;
  error?: string;
}

interface ThemesResponse {
  themes: ThemeSummary[];
  session: { id: string; name: string; locked: boolean } | null;
  error?: string;
}

const CLASSIC = "classic";

/** Points the app-theme stylesheet at this session's theme (none with ?theme=classic). */
export function applyAppTheme(sessionId: string): void {
  const link = document.getElementById(APP_THEME_LINK_ID) as HTMLLinkElement | null;
  if (!link) return;
  const off = new URLSearchParams(window.location.search).get("theme") === CLASSIC;
  link.href = off ? APP_THEME_HREF : `${APP_THEME_HREF}?sessionId=${encodeURIComponent(sessionId)}`;
}

async function postThemes(body: Record<string, unknown>): Promise<void> {
  const res = await fetch("/api/themes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `HTTP ${res.status}`);
  }
}

export function ThemeMenu({ sessionId }: { sessionId: string }) {
  const [data, setData] = useState<ThemesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/themes?sessionId=${encodeURIComponent(sessionId)}`);
      const json = (await res.json().catch(() => ({}))) as ThemesResponse;
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  // The open session's theme colours the app chrome too.
  useEffect(() => {
    applyAppTheme(sessionId);
  }, [sessionId]);

  const pickSession = async (themeId: string) => {
    try {
      await postThemes({ action: "set_session_theme", sessionId, themeId });
      // The canvas pages link the session theme's CSS: reload to apply it.
      window.location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      void load();
    }
  };

  const session = data?.session;
  const themes = data?.themes ?? [];

  return (
    <DropdownMenu onOpenChange={(open) => open && void load()}>
      <Hint label={session?.locked ? `Theme ${session.name} (fixed for this session)` : "Theme (slides + app)"}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            aria-label="Theme"
            className="h-8 gap-1.5 px-2 text-[13px] text-muted-foreground hover:text-foreground xl:px-2.5"
          >
            {error ? <TriangleAlert className="size-4 text-amber-400" /> : <Palette className="size-4" />}
            <span className="hidden xl:inline">{session?.name ?? "Theme"}</span>
            {session?.locked ? <Lock className="size-3 opacity-60" /> : null}
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" className="w-80">
        {error ? <p className="px-2 py-1.5 text-xs text-amber-300">{error}</p> : null}

        <DropdownMenuLabel className="text-xs text-muted-foreground">
          Theme · this session
          {session?.locked ? (
            <span className="mt-0.5 block font-normal">Fixed once the session started. Start a new session to use another.</span>
          ) : (
            <span className="mt-0.5 block font-normal">Can change until your first message.</span>
          )}
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup value={session?.id ?? ""} onValueChange={(v) => void pickSession(v)}>
          {themes.map((t) => (
            <DropdownMenuRadioItem key={t.id} value={t.id} disabled={!!t.error || !!session?.locked} className="items-start">
              <span className="flex min-w-0 flex-col">
                <span>
                  {t.name}
                  {t.source !== "builtin" ? <span className="ml-1.5 text-[11px] text-muted-foreground">{t.source}</span> : null}
                </span>
                {t.error ? (
                  <span className="text-[11px] text-amber-300">{t.error}</span>
                ) : t.description ? (
                  <span className="text-[11px] text-muted-foreground">{t.description}</span>
                ) : null}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>

        <DropdownMenuSeparator />
        <p className="px-2 py-1.5 text-[11px] text-muted-foreground">
          The theme colours the slides and the app (header, side bars). If a theme hides the controls, open the app with ?theme=classic.
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
