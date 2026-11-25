"use client";

import React, { useState, useEffect } from "react";
import type { HtmlNode as HtmlNodeKind } from "@/protocol";
import { buildIframeDocument } from "./iframe-document";
import type { CanvasChannel } from "./canvas-channel";
import { LiveCanvasFrame } from "./live-canvas-frame";

/**
 * `html` canvas node → one full-bleed srcdoc iframe, fully reloaded on
 * every save (new tree revision → LiveCanvasFrame remounts it).
 * The srcdoc itself is composed by the pure buildIframeDocument
 * (vendored libs + /canvas/runtime.js + this node's html/css/js).
 */
export function HtmlNodeView({
  node,
  revision,
  sessionId,
  channel,
}: {
  node: HtmlNodeKind;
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
        sandbox={node.sandbox || "allow-scripts allow-forms allow-same-origin allow-modals allow-popups"}
        channel={channel}
        buildDocument={() =>
          buildIframeDocument({
            html: node.html,
            css: node.css,
            js: node.js,
            kitCss: node.kitCss,
            state: node.state,
            sessionId,
            serverOrigin,
          })
        }
      />
    </div>
  );
}
