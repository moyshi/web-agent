/**
 * Test helper: every query path checks auth first (src/agent/auth.ts,
 * `accountInfo()` of a probe query). Mock queries that only care about turns
 * get an API-key account from this wrapper, so the gate lets them run.
 */

import type { SdkQueryFn } from "@/agent/sdk-runner";

export const API_KEY_ACCOUNT = { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" } as const;

/** A probe query of the runner (accountInfo / supportedModels: no system prompt, no turn). */
function isProbe(params: any): boolean {
  const o = params?.options ?? {};
  return o.persistSession === false && !o.systemPrompt && Array.isArray(o.settingSources) && o.settingSources.length === 0;
}

/**
 * Probe queries answer accountInfo() with an API key without calling `fn`
 * (so mocks that count queries see turns only); supportedModels() is passed
 * on to `fn`'s query. Turn queries go to `fn` unchanged.
 */
export function withApiKey(fn: SdkQueryFn): SdkQueryFn {
  const call = fn as any;
  return ((params: any) => {
    if (isProbe(params)) {
      return Object.assign((async function* () {})(), {
        accountInfo: async () => API_KEY_ACCOUNT,
        supportedModels: () => call(params).supportedModels?.(),
        close: () => {},
      });
    }
    return call(params);
  }) as unknown as SdkQueryFn;
}
