/**
 * Protocol, transport, and security limits.
 *
 * The wire version stamp (PROTOCOL_VERSION) lives in `@/protocol` (src/protocol/version.ts).
 */

export const PROTOCOL_LIMITS = {
  /** Maximum payload size in bytes (1 MB) */
  MAX_PAYLOAD_BYTES: 1024 * 1024,
  /** Maximum number of replay events kept in memory buffer */
  MAX_REPLAY_BUFFER_SIZE: 1000,
  /** SSE Heartbeat interval in milliseconds (15s) */
  SSE_HEARTBEAT_INTERVAL_MS: 15_000,
} as const;
