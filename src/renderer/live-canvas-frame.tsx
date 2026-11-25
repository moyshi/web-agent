"use client";

import React, { useEffect, useLayoutEffect, useMemo } from "react";
import type { CanvasChannel } from "./canvas-channel";
import { canvasFrameKey, slideIdentity } from "./canvas-update";

/**
 * The one srcdoc iframe of a canvas node. Every save is a FULL RELOAD:
 * React keys the iframe by slide identity + tree revision, so a new
 * revision mounts a fresh document. The channel is reset to that revision
 * on mount and opens again on the new document's canvas.ready — run_js
 * waits on it (channel.whenReady) so it always runs in the newest page.
 */
export interface LiveCanvasFrameProps {
  node: { id: string; kind: "html" | "tsx"; title?: string };
  /** Tree revision this document renders (bumps on every valid save). */
  revision: number;
  sessionId?: string;
  serverOrigin: string;
  sandbox: string;
  channel?: CanvasChannel;
  /** Full srcdoc for the CURRENT props (called once per mount). */
  buildDocument: () => string;
}

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function LiveCanvasFrame({
  node,
  revision,
  sessionId,
  serverOrigin,
  sandbox,
  channel,
  buildDocument,
}: LiveCanvasFrameProps) {
  const key = canvasFrameKey(slideIdentity(node, sessionId, serverOrigin), revision);
  // Built once per key: the document only changes with a new revision.
  const srcDoc = useMemo(() => buildDocument(), [key]);

  // A freshly mounted iframe has not said canvas.ready yet. Layout effect:
  // runs in the commit, before the srcdoc can possibly post anything.
  useIsoLayoutEffect(() => {
    channel?.reset(revision);
  }, [channel, key]);

  return (
    <iframe
      key={key}
      data-canvas-frame="true"
      data-revision={revision}
      srcDoc={srcDoc}
      sandbox={sandbox}
      style={{
        width: "100%",
        height: "100%",
        flex: 1,
        border: "none",
        display: "block",
        backgroundColor: "#020617",
      }}
      title={node.title || node.id}
    />
  );
}
