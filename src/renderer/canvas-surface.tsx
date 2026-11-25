"use client";

import React from "react";
import type { ComponentNode } from "@/protocol";
import type { CanvasChannel } from "./canvas-channel";
import { HtmlNodeView } from "./html-node";
import { TsxNodeView } from "./tsx-node";

export interface CanvasSurfaceProps {
  node: ComponentNode;
  sessionId?: string;
  /** Tree revision: a new one (every valid save) fully reloads the iframe. */
  treeRevision?: number;
  /** Parent → iframe channel (ready handshake); run_js waits on it. */
  channel?: CanvasChannel;
}

/**
 * The canvas: one node, one iframe. The retired component-registry's
 * 22-kind switch died with the old protocol vocabulary — only the two
 * kinds the adapter mints survive.
 */
export function CanvasSurface({ node, sessionId, treeRevision = 0, channel }: CanvasSurfaceProps) {
  switch (node.kind) {
    case "html":
      return <HtmlNodeView node={node} revision={treeRevision} sessionId={sessionId} channel={channel} />;
    case "tsx":
      return <TsxNodeView node={node} revision={treeRevision} sessionId={sessionId} channel={channel} />;
    default:
      // Unreachable via validateComponentTree, but the canvas must never
      // throw on a shape it doesn't know — same contract as the old default.
      return (
        <div style={{ color: "#EF4444", fontSize: "12px", padding: "8px" }}>
          Unsupported node kind: {(node as { kind?: string }).kind}
        </div>
      );
  }
}
