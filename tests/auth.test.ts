/**
 * Tests: auth (src/agent/auth.ts). An API key, a gateway token or a cloud
 * provider runs; a Claude subscription (or no auth) is refused before any
 * turn. Same in dev, tests and the package.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect } from "vitest";
import {
  authKind,
  authVerdict,
  buildAgentEnv,
  describeAuthFailure,
  isNotLoggedInMessage,
  NO_API_KEY_HINT,
  SUBSCRIPTION_REFUSED_HINT,
} from "@/agent/auth";
import { AgentSdkRunner, type SdkQueryFn } from "@/agent/sdk-runner";
import { PermissionBroker } from "@/agent/permission-broker";
import { createTestPermissionStore } from "@/agent/permission-store";

function tmp(prefix = "wa-auth-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// accountInfo() shapes, live-checked (SDK 0.3.317, see auth.ts).
const SUBSCRIPTION = { email: "a@b.c", organization: "o", subscriptionType: "Claude Pro", apiProvider: "firstParty" } as const;
const NOTHING = { tokenSource: "none", apiProvider: "firstParty" } as const;
const KEY_AND_LOGIN = { tokenSource: "claude.ai", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" } as const;
const OAUTH_ENV_TOKEN = { tokenSource: "CLAUDE_CODE_OAUTH_TOKEN", apiProvider: "firstParty" } as const;
const GATEWAY_TOKEN = { tokenSource: "ANTHROPIC_AUTH_TOKEN", apiProvider: "firstParty" } as const;
const BEDROCK = { apiProvider: "bedrock" } as const;
const NO_ENV = {};
// A subscription OAuth token (sk-ant-oat...) put in ANTHROPIC_AUTH_TOKEN (fake, short).
const OAT_IN_AUTH_TOKEN = { ANTHROPIC_AUTH_TOKEN: "sk-ant-oat01-fake" };

describe("auth kind from accountInfo()", () => {
  it("an API key wins over a saved login; cloud providers are their own auth", () => {
    expect(authKind(SUBSCRIPTION, NO_ENV)).toBe("subscription");
    expect(authKind(NOTHING, NO_ENV)).toBe("none");
    expect(authKind({}, NO_ENV)).toBe("none");
    expect(authKind(KEY_AND_LOGIN, NO_ENV)).toBe("apiKey");
    expect(authKind({ apiKeySource: "apiKeyHelper" }, NO_ENV)).toBe("apiKey");
    expect(authKind(GATEWAY_TOKEN, NO_ENV)).toBe("apiKey");
    expect(authKind(OAUTH_ENV_TOKEN, NO_ENV)).toBe("subscription");
    expect(authKind({ tokenSource: "something-new" }, NO_ENV)).toBe("subscription");
    expect(authKind(BEDROCK, NO_ENV)).toBe("cloud");
    expect(authKind({ apiProvider: "vertex" }, NO_ENV)).toBe("cloud");
    expect(authKind({ apiProvider: "foundry" }, NO_ENV)).toBe("cloud");
  });
});

describe("authVerdict", () => {
  it("accepts an API key and cloud providers", () => {
    expect(authVerdict(KEY_AND_LOGIN, NO_ENV)).toEqual({ allowed: true, auth: "apiKey" });
    expect(authVerdict(GATEWAY_TOKEN, NO_ENV)).toMatchObject({ allowed: true, auth: "apiKey" });
    expect(authVerdict(BEDROCK, NO_ENV)).toMatchObject({ allowed: true, auth: "cloud" });
    expect(authVerdict({ apiProvider: "vertex" }, NO_ENV).allowed).toBe(true);
    expect(authVerdict({ apiProvider: "foundry" }, NO_ENV).allowed).toBe(true);
  });

  it("refuses a Claude subscription (saved login or OAuth token) and no auth", () => {
    expect(authVerdict(SUBSCRIPTION, NO_ENV)).toEqual({
      allowed: false,
      auth: "subscription",
      title: "API key required",
      hint: SUBSCRIPTION_REFUSED_HINT,
    });
    expect(authVerdict(OAUTH_ENV_TOKEN, NO_ENV).allowed).toBe(false);
    expect(authVerdict(NOTHING, NO_ENV)).toMatchObject({ allowed: false, title: "No API key found", hint: NO_API_KEY_HINT });
    expect(SUBSCRIPTION_REFUSED_HINT).toMatch(/API keys only/);
  });

  it("a subscription OAuth token in ANTHROPIC_AUTH_TOKEN is refused like a subscription", () => {
    expect(authKind(GATEWAY_TOKEN, OAT_IN_AUTH_TOKEN)).toBe("subscription");
    expect(authKind(GATEWAY_TOKEN, { ANTHROPIC_AUTH_TOKEN: "  sk-ant-oat01-fake" })).toBe("subscription");
    expect(authVerdict(GATEWAY_TOKEN, OAT_IN_AUTH_TOKEN)).toEqual({
      allowed: false,
      auth: "subscription",
      title: "API key required",
      hint: SUBSCRIPTION_REFUSED_HINT,
    });
    // A gateway token is still accepted; a real API key still wins.
    expect(authVerdict(GATEWAY_TOKEN, { ANTHROPIC_AUTH_TOKEN: "sk-or-v1-fake" }).allowed).toBe(true);
    expect(authVerdict(KEY_AND_LOGIN, OAT_IN_AUTH_TOKEN).allowed).toBe(true);
    // The verdict never carries the token.
    expect(JSON.stringify(authVerdict(GATEWAY_TOKEN, OAT_IN_AUTH_TOKEN))).not.toContain("sk-ant-oat");
  });

  it("has one signature: accountInfo + the agent env, no mode or override parameter", () => {
    expect(authVerdict.length).toBe(2);
    expect(buildAgentEnv.length).toBeLessThanOrEqual(1);
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "agent", "auth.ts"), "utf8");
    expect(src).not.toMatch(/process\.env\.WEB_AGENT/i);
  });
});

describe("agent env", () => {
  it("keeps API-key / gateway vars and drops a subscription OAuth token", () => {
    const env = { PATH: "/bin", ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "http://gw", CLAUDE_CODE_OAUTH_TOKEN: "oat" };
    expect(buildAgentEnv(env)).toEqual({ PATH: "/bin", ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "http://gw" });
    expect(
      buildAgentEnv({ ANTHROPIC_BASE_URL: "https://gw.example", ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_MODEL: "m", CLAUDE_CODE_OAUTH_TOKEN: "o" })
    ).toEqual({ ANTHROPIC_BASE_URL: "https://gw.example", ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_MODEL: "m" });
  });
});

describe("turn auth errors", () => {
  it("point at ANTHROPIC_API_KEY", () => {
    expect(isNotLoggedInMessage("Not logged in · Please run /login")).toBe(true);
    expect(isNotLoggedInMessage("connect ECONNREFUSED 127.0.0.1:8080")).toBe(false);
    const bad = describeAuthFailure("Invalid API key · Fix external API key");
    expect(bad?.title).toBe("API key not accepted");
    expect(bad?.description).toContain("ANTHROPIC_API_KEY");
    expect(bad?.description).not.toMatch(/\blog ?in\b/i);
    expect(describeAuthFailure("Not logged in · Please run /login")?.title).toBe("API key not accepted");
    expect(describeAuthFailure(NO_API_KEY_HINT)?.title).toBe("No API key found");
    expect(describeAuthFailure("connect ECONNREFUSED")).toBeNull();
  });
});

describe("the gate in the runner", () => {
  function runnerWith(info: Record<string, unknown>) {
    let turnQueries = 0;
    const activities: any[] = [];
    const store = createTestPermissionStore(path.join(tmp(), "permissions.json"));
    const runner = new AgentSdkRunner({
      store,
      broker: new PermissionBroker({ store, emitRequest: () => {}, emitResolved: () => {} }),
      events: { emitActivity: (_sid, p) => activities.push(p), setStatus: () => {} },
      canvasTools: { execute: async () => "{}" },
      sessions: { getSession: () => ({ workspacePath: tmp() }) },
      queryFn: ((params: { options?: { persistSession?: boolean } }) => {
        if (params.options?.persistSession !== false) turnQueries++;
        return Object.assign((async function* () {})(), { accountInfo: async () => info, close: () => {} });
      }) as unknown as SdkQueryFn,
    });
    return { runner, activities, turns: () => turnQueries };
  }

  it("authStatus() = the verdict (+ the login's email when there is one)", async () => {
    expect(await runnerWith(SUBSCRIPTION).runner.authStatus()).toMatchObject({
      allowed: false,
      auth: "subscription",
      email: "a@b.c",
    });
    expect(await runnerWith(KEY_AND_LOGIN).runner.authStatus()).toMatchObject({ allowed: true, auth: "apiKey" });
  });

  it("a subscription-only machine gets no turn, only the refusal", async () => {
    const { runner, activities, turns } = runnerWith(SUBSCRIPTION);
    await runner.submit("sess-sub", "hi");
    expect(turns()).toBe(0);
    const err = activities.find((a) => a.kind === "error");
    expect(err.title).toBe("API key required");
    expect(err.description).toBe(SUBSCRIPTION_REFUSED_HINT);
  });

  it("no auth at all: no turn, the no-key hint", async () => {
    const { runner, activities, turns } = runnerWith(NOTHING);
    await runner.submit("sess-none", "hi");
    expect(turns()).toBe(0);
    expect(activities.find((a) => a.kind === "error").title).toBe("No API key found");
  });

  it("a subscription OAuth token in ANTHROPIC_AUTH_TOKEN gets no turn", async () => {
    const saved = process.env.ANTHROPIC_AUTH_TOKEN;
    process.env.ANTHROPIC_AUTH_TOKEN = OAT_IN_AUTH_TOKEN.ANTHROPIC_AUTH_TOKEN;
    try {
      const { runner, activities, turns } = runnerWith(GATEWAY_TOKEN);
      await runner.submit("sess-oat", "hi");
      expect(turns()).toBe(0);
      expect(activities.find((a) => a.kind === "error").title).toBe("API key required");
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
      else process.env.ANTHROPIC_AUTH_TOKEN = saved;
    }
  });

  it("with an API key the turn runs", async () => {
    const { runner, turns } = runnerWith(KEY_AND_LOGIN);
    await runner.submit("sess-key", "hi");
    expect(turns()).toBe(1);
  });
});
