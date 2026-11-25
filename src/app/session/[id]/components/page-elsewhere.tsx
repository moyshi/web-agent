"use client";

import React, { useEffect, useState } from "react";
import { MonitorSmartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AwayReason } from "../hooks/use-session-events";

/**
 * One live page per session: shown while another page has the session.
 * Covers the whole view (the last canvas stays visible, dimmed, and
 * nothing behind it can be used). "Move here" takes the session; "Stay
 * there" leaves a small "Open in another page" note with the same button.
 */
export function PageElsewhere({ away, onMoveHere }: { away: AwayReason | null; onMoveHere: () => void }) {
  const [stayed, setStayed] = useState(false);
  // A new reason (opened → moved away) asks again.
  useEffect(() => setStayed(false), [away]);
  if (!away) return null;

  const question =
    away === "moved"
      ? "This session moved to another page. Move it back here?"
      : "This session is open in another page. Move it here?";

  return (
    <div
      data-testid="page-elsewhere"
      data-away={away}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/70 p-6 backdrop-blur-[2px]"
    >
      {stayed ? (
        <div className="flex items-center gap-3 rounded-lg border bg-card px-4 py-3 text-sm shadow-lg">
          <MonitorSmartphone className="size-4 text-muted-foreground" />
          <span>Open in another page</span>
          <Button size="sm" onClick={onMoveHere}>
            Move here
          </Button>
        </div>
      ) : (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="page-elsewhere-title"
          className="flex w-full max-w-sm flex-col gap-4 rounded-xl border bg-card p-5 shadow-xl animate-in fade-in-0 zoom-in-95 duration-200"
        >
          <div className="flex items-start gap-3">
            <MonitorSmartphone className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <p id="page-elsewhere-title" className="text-sm font-medium">
              {question}
            </p>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setStayed(true)}>
              Stay there
            </Button>
            <Button size="sm" onClick={onMoveHere}>
              Move here
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
