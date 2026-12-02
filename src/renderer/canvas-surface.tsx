"use client";

import React from "react";
import type { ComponentNode } from "@/protocol";
import type { CanvasChannel } from "./canvas-channel";
import { buildIframeDocument } from "./iframe-document";
import { LiveCanvasFrame } from "./live-canvas-frame";

export interface CanvasSurfaceProps {
  node: ComponentNode;
  sessionId?: string;
  /** Tree revision: a new one (every valid save) fully reloads the iframe. */
  treeRevision?: number;
  /** Parent → iframe channel (ready handshake); run_js waits on it. */
  channel?: CanvasChannel;
}

const SANDBOX = "allow-scripts allow-forms allow-same-origin allow-modals allow-popups";

/**
 * The canvas: one node (`html` or `tsx`), one full-bleed srcdoc iframe,
 * fully reloaded on every save (new tree revision → LiveCanvasFrame
 * remounts it). The srcdoc is composed by the pure buildIframeDocument
 * (vendored kit + /canvas/runtime.js + the node's markup or its
 * SERVER-COMPILED tsx module). Submits go through postMessage to the
 * parent bridge, never a direct fetch.
 */
export function CanvasSurface({ node, sessionId, treeRevision = 0, channel }: CanvasSurfaceProps) {
  if (node.kind !== "html" && node.kind !== "tsx") {
    // Unreachable via validateComponentTree, but the canvas must never
    // throw on a shape it doesn't know.
    return (
      <div style={{ color: "#EF4444", fontSize: "12px", padding: "8px" }}>
        Unsupported node kind: {(node as { kind?: string }).kind}
      </div>
    );
  }
  // Only rendered on the client (the tree arrives over SSE).
  const serverOrigin = typeof window !== "undefined" ? window.location.origin : "";
  const common = { kitCss: node.kitCss, state: node.state, sessionId, serverOrigin };

  return (
    <div
      id={node.id}
      style={{
        width: "100%",
        height: "100%",
        borderRadius: "0px",
        overflow: "hidden",
        backgroundColor: "var(--background)",
        display: "flex",
        flexDirection: "column",
        ...node.style,
      }}
    >
      <LiveCanvasFrame
        node={node}
        revision={treeRevision}
        sessionId={sessionId}
        serverOrigin={serverOrigin}
        sandbox={(node.kind === "html" && node.sandbox) || SANDBOX}
        channel={channel}
        buildDocument={() =>
          node.kind === "tsx"
            ? buildIframeDocument({ ...common, mode: "tsx", compiled: node.compiled, chunks: node.chunks })
            : buildIframeDocument({ ...common, html: node.html, css: node.css, js: node.js })
        }
      />
    </div>
  );
}
