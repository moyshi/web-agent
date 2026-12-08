"use client";

import React from "react";
import { Loader2 } from "lucide-react";
import type { ComponentNode } from "@/protocol";
import type { CanvasChannel } from "@/renderer/canvas-channel";
import { CanvasSurface } from "@/renderer/canvas-surface";

/**
 * Full-width Workspace Canvas + overlay host. The canvas itself is one
 * full-bleed iframe (CanvasSurface); approval cards and the permission
 * drawer float above it as absolutely-positioned children.
 */

export interface CanvasFrameProps {
  canvasNode: ComponentNode | null;
  treeRevision: number;
  sessionId: string;
  /** Parent → iframe channel from useCanvasBridge. */
  channel?: CanvasChannel;
  /** Overlays (approval cards, permission drawer) hosted above the canvas. */
  overlays?: React.ReactNode;
}

export function CanvasFrame({ canvasNode, treeRevision, sessionId, channel, overlays }: CanvasFrameProps) {
  return (
    // `isolate`: overlay z-indexes stay scoped to the canvas, so app popovers
    // (model picker, menus, tooltips — portaled to <body>) always sit above them.
    <main data-tour="canvas" className="relative isolate flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
      <div className="relative flex min-w-0 flex-1 overflow-hidden">
        {canvasNode ? (
          <CanvasSurface node={canvasNode} treeRevision={treeRevision} sessionId={sessionId} channel={channel} />
        ) : (
          // Before the first bootstrap: a quiet placeholder instead of a blank pane.
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground animate-in fade-in-0 duration-700">
            <Loader2 className="size-4 animate-spin" /> Loading the canvas…
          </div>
        )}
      </div>
      {overlays}
    </main>
  );
}
