/**
 * Client review fixes: the Permissions drawer's load/save wrappers never
 * reject and never hand the drawer a refusal as if it were a state.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPermissions, putPermissions } from "@/app/session/[id]/hooks/use-session-actions";

function stubFetch(impl: () => Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(impl));
  vi.spyOn(console, "error").mockImplementation(() => {});
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("permissions drawer wrappers", () => {
  it("a refused GET (403 {error}) is null, not a state without `global` (the drawer crashed on effective.mode)", async () => {
    stubFetch(async () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }));
    await expect(fetchPermissions("s")).resolves.toBeNull();
  });

  it("a network failure on GET is null", async () => {
    stubFetch(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(fetchPermissions("s")).resolves.toBeNull();
  });

  it("a good GET is passed through", async () => {
    const state = { global: { mode: "default", rules: { Bash: "ask" } } };
    stubFetch(async () => new Response(JSON.stringify(state), { status: 200 }));
    await expect(fetchPermissions("s")).resolves.toEqual(state);
  });

  it("a failed PUT never rejects (Save's click handler had an unhandled rejection)", async () => {
    stubFetch(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(putPermissions("s", "global", "default", {})).resolves.toBeUndefined();
    stubFetch(async () => new Response("{}", { status: 500 }));
    await expect(putPermissions("s", "session", "plan", {})).resolves.toBeUndefined();
  });
});
