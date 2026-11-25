/**
 * Protocol, transport, and security limits.
 *
 * The wire version stamp (PROTOCOL_VERSION) lives in `@/protocol` (src/protocol/version.ts).
 */

export const PROTOCOL_LIMITS = {
  /** Maximum nesting depth of component nodes */
  MAX_TREE_DEPTH: 32,
  /** Maximum number of nodes in a component tree */
  MAX_NODE_COUNT: 1000,
  /** Maximum payload size in bytes (1 MB) */
  MAX_PAYLOAD_BYTES: 1024 * 1024,
  /** Maximum number of replay events kept in memory buffer */
  MAX_REPLAY_BUFFER_SIZE: 1000,
  /** Maximum capability handle lifetime in milliseconds (10 minutes) */
  CAPABILITY_HANDLE_TTL_MS: 10 * 60 * 1000,
  /** SSE Heartbeat interval in milliseconds (15s) */
  SSE_HEARTBEAT_INTERVAL_MS: 15_000,
  /** SSE Lifetime timeout before forced reconnect in milliseconds (55s) */
  SSE_LIFETIME_TIMEOUT_MS: 55_000,
  /** Loopback default address */
  LOOPBACK_ADDRESS: "127.0.0.1",
} as const;
