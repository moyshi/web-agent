/**
 * Tests: the login check is cached for the server run (launch no longer
 * pays the ~740 ms probe each time). cachedAuthStatus(): one probe for
 * concurrent callers, verdict kept until refresh, a throw is not cached and
 * propagates. GET /api/auth uses it (?fresh=1 re-probes); POST /api/sessions
 * "new" warms it without waiting. The public gate before a turn still runs
 * the real authStatus().
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, afterEach, vi } from "vitest";
import { AgentSdkRunner, type SdkQueryFn } from "@/agent/sdk-runner";
import { PermissionBroker } from "@/agent/permission-broker";
import { createTestPermissionStore } from "@/agent/permission-store";
import { defaultEngine } from "@/agent/engine";
import { GET as getAuth } from "@/app/api/auth/route";
import { POST as postSessions } from "@/app/api/sessions/route";
import { getCurrentWorkspace } from "@/agent/app-prefs";

const KEY = { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" } as const;
const SUBSCRIPTION = { email: "a@b.c", subscriptionType: "Claude Pro", apiProvider: "firstParty" } as const;

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wa-authcache-"));
}

/** A runner whose probe queries answer accountInfo() via `info` (counted). */
function runnerWith(info: () => Promise<Record<string, unknown>>) {
  const counts = { probes: 0, turns: 0 };
  const store = createTestPermissionStore(path.join(tmp(), "permissions.json"));
  const runner = new AgentSdkRunner({
    store,
    broker: new PermissionBroker({ store, emitRequest: () => {}, emitResolved: () => {} }),
    events: { emitActivity: () => {}, setStatus: () => {} },
    canvasTools: { execute: async () => "{}" },
    sessions: { getSession: () => ({ workspacePath: tmp() }) },
    queryFn: ((params: { options?: { persistSession?: boolean } }) => {
      if (params.options?.persistSession === false) counts.probes++;
      else counts.turns++;
      return Object.assign((async function* () {})(), { accountInfo: info, close: () => {} });
    }) as unknown as SdkQueryFn,
  });
  return { runner, counts };
}

const loopback = (url: string, init?: RequestInit) =>
  new Request(`http://127.0.0.1:3000${url}`, { ...init, headers: { host: "127.0.0.1:3000", ...(init?.headers ?? {}) } });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cachedAuthStatus()", () => {
  it("concurrent callers share one probe; the verdict is cached after", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { runner, counts } = runnerWith(async () => {
      await gate;
      return KEY;
    });
    const a = runner.cachedAuthStatus();
    const b = runner.cachedAuthStatus();
    release();
    expect(await a).toMatchObject({ allowed: true });
    expect(await b).toBe(await a);
    expect(await runner.cachedAuthStatus()).toBe(await a);
    expect(counts.probes).toBe(1);
  });

  it("a refusal is cached too; refresh re-probes and replaces it", async () => {
    let info: Record<string, unknown> = SUBSCRIPTION;
    const { runner, counts } = runnerWith(async () => info);
    expect(await runner.cachedAuthStatus()).toMatchObject({ allowed: false, auth: "subscription" });
    expect(await runner.cachedAuthStatus()).toMatchObject({ allowed: false });
    expect(counts.probes).toBe(1);
    info = KEY; // e.g. the user set ANTHROPIC_API_KEY, then Recheck
    expect(await runner.cachedAuthStatus({ refresh: true })).toMatchObject({ allowed: true });
    expect(await runner.cachedAuthStatus()).toMatchObject({ allowed: true });
    expect(counts.probes).toBe(2);
  });

  it("a probe that throws is not cached and its error reaches the caller", async () => {
    let fail = true;
    const { runner, counts } = runnerWith(async () => {
      if (fail) throw new Error("spawn claude ENOENT");
      return KEY;
    });
    await expect(runner.cachedAuthStatus()).rejects.toThrow(/ENOENT/);
    fail = false;
    expect(await runner.cachedAuthStatus()).toMatchObject({ allowed: true });
    expect(counts.probes).toBe(2);
  });

  it("the public gate before a turn runs the real authStatus(), not the cache", async () => {
    const { runner } = runnerWith(async () => KEY);
    await runner.cachedAuthStatus();
    const real = vi.spyOn(runner, "authStatus");
    const cached = vi.spyOn(runner, "cachedAuthStatus");
    await runner.submit("sess-gate", "hi");
    expect(real).toHaveBeenCalledTimes(1);
    expect(cached).not.toHaveBeenCalled();
  });
});

describe("routes", () => {
  it("GET /api/auth answers from the cache; ?fresh=1 refreshes", async () => {
    const spy = vi
      .spyOn(defaultEngine.runner, "cachedAuthStatus")
      .mockResolvedValue({ allowed: true, auth: "apiKey" } as never);
    const res = await getAuth(loopback("/api/auth"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ allowed: true });
    expect(spy).toHaveBeenLastCalledWith({ refresh: false, folder: getCurrentWorkspace() });
    await getAuth(loopback("/api/auth?fresh=1"));
    expect(spy).toHaveBeenLastCalledWith({ refresh: true, folder: getCurrentWorkspace() });
    // A session's folder; a hand-picked ?folder= is not a thing (the start screen's folder).
    const folder = tmp();
    vi.spyOn(defaultEngine, "resolveSession").mockImplementation(
      (id: string) => (id === "sess-x" ? { workspacePath: folder } : undefined) as never
    );
    await getAuth(loopback("/api/auth?session=sess-x"));
    expect(spy).toHaveBeenLastCalledWith({ refresh: false, folder });
    await getAuth(loopback(`/api/auth?folder=${encodeURIComponent(folder)}`));
    expect(spy).toHaveBeenLastCalledWith({ refresh: false, folder: getCurrentWorkspace() });
    expect(path.resolve(folder)).not.toBe(path.resolve(getCurrentWorkspace()));
    expect((await getAuth(loopback("/api/auth?session=no-such-session"))).status).toBe(404);
  });

  it("GET /api/auth: a failed check is a 500 with its error, never allowed", async () => {
    vi.spyOn(defaultEngine.runner, "cachedAuthStatus").mockRejectedValue(new Error("probe died"));
    const res = await getAuth(loopback("/api/auth"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "probe died" });
  });

  it("POST /api/sessions new warms the check without waiting for it", async () => {
    let settled = false;
    const spy = vi.spyOn(defaultEngine.runner, "cachedAuthStatus").mockImplementation(() =>
      new Promise((_, reject) => setTimeout(() => ((settled = true), reject(new Error("later"))), 50))
    );
    const res = await postSessions(
      loopback("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "new", workspacePath: tmp() }),
      })
    );
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false); // answered before the probe finished
    await new Promise((r) => setTimeout(r, 80)); // its rejection is swallowed (no unhandled error)
  });
});
