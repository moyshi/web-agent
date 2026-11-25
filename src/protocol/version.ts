/**
 * Protocol: wire version stamp.
 *
 * Single source of truth for the protocol version carried by every
 * Envelope and ComponentTree. Clients and server refuse mismatches.
 */
export const PROTOCOL_VERSION = "1.0" as const;
export type ProtocolVersion = typeof PROTOCOL_VERSION;