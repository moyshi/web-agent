import { describe, it, expect, vi } from "vitest";
import { createEventStream } from "@/transport/events-stream";
import { ReplayBuffer } from "@/transport/replay-buffer";
import { isLoopbackAddress, isLoopbackHostname, validateLoopbackRequest, requireLoopback } from "@/transport/loopback-auth";
import type { ServerEvent } from "@/protocol";

describe("Transport Layer", () => {
  describe("SSE Lifecycle", () => {
    it("handles abort signal and cleans up without throwing", () => {
      const abortController = new AbortController();
      const mockRequest = new Request("http://127.0.0.1:3000/api/stream", {
        signal: abortController.signal,
      });

      const sse = createEventStream(mockRequest);
      expect(sse.isClosed()).toBe(false);

      // Abort signal
      abortController.abort();
      expect(sse.isClosed()).toBe(true);

      // Enqueue after abort should safely return false without throwing ERR_INVALID_STATE
      const dummyEnv: ServerEvent = {
        protocol: "1.0",
        eventId: "ev-1",
        nativeSessionId: "n1",
        emittedAt: new Date().toISOString(),
        type: "session.status",
        payload: { nativeStatus: "ready" },
      };

      expect(() => sse.sendEvent(dummyEnv)).not.toThrow();
      expect(sse.sendEvent(dummyEnv)).toBe(false);

      // Multiple close calls are idempotent
      expect(() => sse.close()).not.toThrow();
    });

    it("reader cancellation cleans up stream safely", async () => {
      const mockRequest = new Request("http://127.0.0.1:3000/api/stream");
      const sse = createEventStream(mockRequest);

      const reader = sse.stream.getReader();
      await reader.cancel();

      expect(sse.isClosed()).toBe(true);
    });
  });

  describe("ReplayBuffer", () => {
    it("replays events after lastEventId and evicts when capacity exceeded", () => {
      const buffer = new ReplayBuffer(3); // Small capacity for test

      const makeEvent = (seq: number): ServerEvent => ({
        protocol: "1.0",
        eventId: `ev-${seq}`,
        nativeSessionId: "n1",
        emittedAt: new Date().toISOString(),
        type: "activity.append",
        payload: {
          activityId: `act-${seq}`,
          timestamp: new Date().toISOString(),
          kind: "tool",
          title: `Step ${seq}`,
        },
      });

      buffer.append(makeEvent(1));
      buffer.append(makeEvent(2));
      buffer.append(makeEvent(3));

      expect(buffer.size()).toBe(3);

      const sinceEv1 = buffer.getEventsSince("ev-1");
      expect(sinceEv1?.length).toBe(2);
      expect(sinceEv1?.[0].eventId).toBe("ev-2");
      expect(sinceEv1?.[1].eventId).toBe("ev-3");

      // Push 4th event, causing ev-1 to be evicted
      buffer.append(makeEvent(4));
      expect(buffer.size()).toBe(3);

      // Since ev-1 was evicted, getEventsSince("ev-1") returns null (requiring snapshot resync)
      const afterEviction = buffer.getEventsSince("ev-1");
      expect(afterEviction).toBeNull();
    });
  });

  describe("Loopback Auth", () => {
    it("recognizes loopback addresses and validates origin/host", () => {
      expect(isLoopbackAddress("127.0.0.1")).toBe(true);
      expect(isLoopbackAddress("::1")).toBe(true);
      expect(isLoopbackAddress("localhost")).toBe(true);
      expect(isLoopbackAddress("192.168.1.5")).toBe(false);
      expect(isLoopbackHostname("web-agent.localhost")).toBe(true);
      expect(isLoopbackHostname("fix-ui.web-agent.localhost")).toBe(true);
      expect(isLoopbackHostname("WEB-AGENT.LOCALHOST.")).toBe(true);
      expect(isLoopbackHostname("127.0.0.1")).toBe(true);
      expect(isLoopbackHostname("localhost.evil.example")).toBe(false);
      expect(isLoopbackHostname("notlocalhost")).toBe(false);
      expect(isLoopbackHostname(".localhost")).toBe(false);
      expect(isLoopbackHostname("a..localhost")).toBe(false);

      const validReq = new Request("http://127.0.0.1:3000/api/health", {
        headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" },
      });
      expect(validateLoopbackRequest(validReq).authenticated).toBe(true);

      const invalidHostReq = new Request("http://example.com/api/health", {
        headers: { host: "example.com" },
      });
      expect(validateLoopbackRequest(invalidHostReq).authenticated).toBe(false);
    });

    it("requireLoopback: null on loopback, 403 Response otherwise (route-handler gate)", async () => {
      // Loopback Host (and Origin when present) → may proceed
      const loopbackReq = new Request("http://localhost:3000/api/canvas/submit", {
        method: "POST",
        headers: { host: "localhost:3000", origin: "http://localhost:3000" },
      });
      expect(requireLoopback(loopbackReq)).toBeNull();

      // Non-loopback Host → immediate 403 JSON response
      const remoteReq = new Request("http://example.com/api/canvas/submit", {
        method: "POST",
        headers: { host: "example.com" },
      });
      const denied = requireLoopback(remoteReq);
      expect(denied).not.toBeNull();
      expect(denied!.status).toBe(403);
      const body = (await denied!.json()) as { error: string };
      expect(body.error).toContain("Disallowed host");

      // Loopback Host but non-loopback Origin → 403
      const badOriginReq = new Request("http://127.0.0.1:3000/api/canvas/submit", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", origin: "http://evil.example" },
      });
      expect(requireLoopback(badOriginReq)!.status).toBe(403);
    });
  });
});
