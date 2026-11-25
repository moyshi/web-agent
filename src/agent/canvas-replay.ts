/**
 * Agent Layer: Canvas Replay → Activity Reconstruction (live-canvas)
 *
 * Slimmed to ACTIVITY reconstruction only: the canvas state no longer
 * walks the transcript — bootstrap/refresh READS THE AGENT'S ENTRY FILE
 * FROM DISK (canvas-watcher owns the live path). What survives here is
 * `transcriptToActivities` (sdk-event-map) plus a cap so a long-lived
 * session doesn't replay an unbounded transcript into the overlay.
 */

import type { ActivityPayload } from "@/protocol";
import { transcriptToActivities, type SdkMessageLike } from "./sdk-event-map";

export interface TranscriptMessage {
  type: "user" | "assistant" | "system";
  uuid?: string;
  session_id?: string;
  message?: unknown;
  parent_tool_use_id?: string | null;
  parent_agent_id?: string | null;
  /** The JSONL line's time (stamped by fetchTranscript); the card's time. */
  timestamp?: string;
}

/** Cap on reconstructed overlay activity (last N messages kept). */
export const REPLAY_ACTIVITY_CAP = 500;

export interface ActivityReconstruction {
  /** Rebuilt overlay Stream history (oldest → newest, capped). */
  activities: ActivityPayload[];
  /** True when the transcript contained at least one message. */
  sawTranscript: boolean;
}

/** Rebuilds the overlay activity history from the SDK transcript. */
export function reconstructActivities(messages: TranscriptMessage[]): ActivityReconstruction {
  const activities = transcriptToActivities(messages.map((m) => m as unknown as SdkMessageLike));
  return {
    activities: activities.slice(-REPLAY_ACTIVITY_CAP),
    sawTranscript: messages.length > 0,
  };
}