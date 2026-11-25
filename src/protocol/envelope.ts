/**
 * Protocol: Envelope — the frame every server event rides in.
 *
 * Honest identity: `eventId` is "<sessionId>-<n>", monotonic per session.
 * The legacy fake `sequence` (Date.now()) and fabricated `rendererSessionId`
 * are gone — nothing consumed them.
 */
import type { ProtocolVersion } from "./version";

export interface Envelope<TType extends string = string, TPayload = unknown> {
  protocol: ProtocolVersion;
  /** "<sessionId>-<n>" — monotonic per session; SSE replay/dedupe key. */
  eventId: string;
  nativeSessionId: string;
  agentId?: string;
  /** ISO 8601 */
  emittedAt: string;
  /** Tree revision this event refers to, when applicable. */
  treeRevision?: number;
  type: TType;
  payload: TPayload;
}