"use client";

import React, { useState, useEffect } from "react";
import type { TsxNode as TsxNodeKind } from "@/protocol";
import { buildIframeDocument } from "./iframe-document";
import type { CanvasChannel } from "./canvas-channel";
import { LiveCanvasFrame } from "./live-canvas-frame";

/**
 * `tsx` canvas node → one full-bleed srcdoc iframe that runs the
 * node's SERVER-COMPILED component (canvas-compiler) and renders it into
 * ONE React root. Every save fully reloads it (new tree revision).
 * Same runtime as html slides (/canvas/runtime.js): submit goes
 * through postMessage to the parent bridge, never a direct fetch.
 */
export function TsxNodeView({
  node,
  revision,
  sessionId,
  channel,
}: {
  node: TsxNodeKind;
  revision: number;
  sessionId?: string;
  channel?: CanvasChannel;
}) {
  const [clientOrigin, setClientOrigin] = useState<string>("");

  useEffect(() => {
    if (typeof window !== "undefined" && window.location?.origin) {
      setClientOrigin(window.location.origin);
    }
  }, []);

  const serverOrigin = clientOrigin || (typeof window !== "undefined" && window.location?.origin ? window.location.origin : "");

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
        revision={revision}
        sessionId={sessionId}
        serverOrigin={serverOrigin}
        sandbox="allow-scripts allow-forms allow-same-origin allow-modals allow-popups"
        channel={channel}
        buildDocument={() =>
          buildIframeDocument({
            compiled: node.compiled,
            chunks: node.chunks,
            kitCss: node.kitCss,
            state: node.state,
            sessionId,
            serverOrigin,
            mode: "tsx",
          })
        }
      />
    </div>
  );
}
