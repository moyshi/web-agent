/**
 * Auth: web-agent runs with an API key, an API gateway token
 * (ANTHROPIC_AUTH_TOKEN) or a cloud provider (Bedrock, Vertex, Foundry)
 * only. Anthropic's Agent SDK terms: third-party products may not offer
 * claude.ai login to their users. Claude Code uses whatever credentials the
 * machine has, so a user with a saved subscription login and no key is
 * REFUSED before any turn, never silently run on their subscription.
 *
 * `authVerdict()` is the single decision; every query path goes through
 * `AgentSdkRunner.assertAuthAllowed()` → `authVerdict()`.
 *
 * Live-checked (SDK 0.3.317, Windows, a machine logged in with Claude Pro),
 * `accountInfo()` of a probe query:
 * - no key:                       { email, organization, subscriptionType: "Claude Pro", apiProvider: "firstParty" }
 * - not logged in, no key:        { tokenSource: "none", apiProvider: "firstParty" }
 * - ANTHROPIC_API_KEY set:        { tokenSource: "claude.ai", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" }
 *   (the saved login still shows as tokenSource, but a turn uses the key:
 *   with a dummy key it fails "Invalid API key · Fix external API key")
 * - CLAUDE_CODE_OAUTH_TOKEN set:  { tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" } (+ key → the key wins, same turn check)
 * - ANTHROPIC_AUTH_TOKEN set:     { tokenSource: "ANTHROPIC_AUTH_TOKEN" } (a bearer token for an API gateway)
 * - CLAUDE_CODE_USE_BEDROCK=1:    { apiProvider: "bedrock" }
 * - ANTHROPIC_BASE_URL (gateway, e.g. OpenRouter) + key or token: the same
 *   shapes as above (apiProvider stays "firstParty"); live turns went to the
 *   gateway (2026-11-21: OpenRouter model ids + error shapes in the transcript).
 * So an API key source wins over any token source; the agent env also drops
 * CLAUDE_CODE_OAUTH_TOKEN (a subscription token), and a subscription OAuth
 * token (sk-ant-oat…) placed in ANTHROPIC_AUTH_TOKEN is refused too.
 */

import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk";
import type { Env } from "./app-paths";
import { connectionEnv, type SettingsEnv } from "./connection";

export const NO_API_KEY_HINT =
  "No API key found. Paste an API key (get one at console.anthropic.com) or a gateway token below, " +
  "or in Settings; ANTHROPIC_API_KEY in the environment works too.";
export const SUBSCRIPTION_REFUSED_HINT =
  "web-agent works with API keys only, not a Claude subscription login. " +
  "Paste an API key (get one at console.anthropic.com) below or in Settings.";
export const BAD_API_KEY_HINT = "Check the API key in Settings or ANTHROPIC_API_KEY (get a key at console.anthropic.com).";

/** How Claude Code would authenticate, from `accountInfo()`. */
export type AuthKind = "apiKey" | "cloud" | "subscription" | "none";

/** Token sources that are API credentials, not a Claude subscription. */
const API_TOKEN_SOURCES = new Set(["ANTHROPIC_AUTH_TOKEN"]);

/** Prefix of a Claude subscription OAuth token (what a subscription login issues). */
const SUBSCRIPTION_TOKEN_PREFIX = "sk-ant-oat";

/**
 * How Claude Code would authenticate, from `accountInfo()` and the agent's
 * env (the env is only checked for a subscription token in
 * ANTHROPIC_AUTH_TOKEN; the token itself is never logged or returned).
 */
export function authKind(info: AccountInfo, env: Env): AuthKind {
  // Bedrock, Vertex, Foundry…: auth is outside Anthropic's login.
  if (info.apiProvider && info.apiProvider !== "firstParty") return "cloud";
  // A key is what a turn uses even when a login is saved too (see top).
  if (info.apiKeySource && info.apiKeySource !== "none") return "apiKey";
  if (info.tokenSource && API_TOKEN_SOURCES.has(info.tokenSource)) {
    // A subscription OAuth token put in ANTHROPIC_AUTH_TOKEN is still a subscription.
    if (env.ANTHROPIC_AUTH_TOKEN?.trim().startsWith(SUBSCRIPTION_TOKEN_PREFIX)) return "subscription";
    return "apiKey";
  }
  // Any other token (claude.ai, CLAUDE_CODE_OAUTH_TOKEN, unknown) = a subscription.
  if (info.email || info.subscriptionType || (info.tokenSource && info.tokenSource !== "none")) return "subscription";
  return "none";
}

export interface AuthVerdict {
  allowed: boolean;
  auth: AuthKind;
  /** Refused: a short title + what to do. */
  title?: string;
  hint?: string;
}

/**
 * THE auth decision: an API key or a cloud provider runs, anything else is
 * refused. `env` = the env the agent runs with (`buildAgentEnv()`).
 */
export function authVerdict(info: AccountInfo, env: Env): AuthVerdict {
  const auth = authKind(info, env);
  if (auth === "apiKey" || auth === "cloud") return { allowed: true, auth };
  if (auth === "subscription") return { allowed: false, auth, title: "API key required", hint: SUBSCRIPTION_REFUSED_HINT };
  return { allowed: false, auth, title: "No API key found", hint: NO_API_KEY_HINT };
}

/**
 * The agent's env: `env` + the settings.json `env` entries on top (Claude
 * Code's order, see connection.ts), without CLAUDE_CODE_OAUTH_TOKEN (a
 * subscription token is never used).
 */
export function buildAgentEnv(
  env: Env = process.env,
  settingsEnvs: SettingsEnv[] = []
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = connectionEnv(env, settingsEnvs);
  delete out.CLAUDE_CODE_OAUTH_TOKEN;
  return out;
}

/** Claude Code's turn errors when there is no usable key. */
export function isNotLoggedInMessage(message: string): boolean {
  return /not logged in|please run \/login|invalid api key|oauth token (has )?expired|authentication_error/i.test(message);
}

/** The auth gate's refusal, thrown before a turn starts. */
export class AuthRefusedError extends Error {
  constructor(readonly verdict: AuthVerdict) {
    super(verdict.hint ?? "Not allowed to run.");
    this.name = "AuthRefusedError";
  }
}

/** Title + description of a turn error that is an auth problem, else null. */
export function describeAuthFailure(message: string): { title: string; description: string } | null {
  if (message === NO_API_KEY_HINT) return { title: "No API key found", description: message };
  if (message === SUBSCRIPTION_REFUSED_HINT) return { title: "API key required", description: message };
  if (!isNotLoggedInMessage(message)) return null;
  return { title: "API key not accepted", description: `${message}\n${BAD_API_KEY_HINT}` };
}
