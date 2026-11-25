// Live test: does a user message pushed into
// the streaming input WHILE a turn runs reach that same turn (mid-turn steer)?
//
// Usage (API key auth, like the app — see src/agent/auth.ts; needs
// ANTHROPIC_API_KEY or ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN):
//   node scripts/live-steer-test.mjs [priority] [model]
//   priority: none | now | next | later   (SDKUserMessage.priority; default none)
//   model:    default claude-haiku-5-5
import { query } from "@anthropic-ai/claude-agent-sdk";

const PRIORITY = process.argv[2] ?? "none";
const MODEL = process.argv[3] ?? "claude-haiku-5-5";
const t0 = Date.now();
const ts = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(7);
const log = (...a) => console.log(ts(), ...a);

/** Same shape as InputQueue in src/agent/sdk-runner.ts. */
class InputQueue {
  items = [];
  waiters = [];
  ended = false;
  push(msg) {
    if (this.ended) return;
    const w = this.waiters.shift();
    if (w) w({ value: msg, done: false });
    else this.items.push(msg);
  }
  end() {
    this.ended = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

const userMsg = (text, priority) => {
  const m = { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
  if (priority && priority !== "none") m.priority = priority;
  return m;
};

// Same env as the app (buildAgentEnv): API key / gateway vars, no subscription token.
const { CLAUDE_CODE_OAUTH_TOKEN: _o, ...env } = process.env;
if (!env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN) {
  console.error("Set ANTHROPIC_API_KEY (or ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN) first.");
  process.exit(1);
}

const input = new InputQueue();
const abort = new AbortController();
const q = query({
  prompt: input,
  options: {
    model: MODEL,
    cwd: process.cwd(),
    persistSession: false,
    includePartialMessages: false,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    settingSources: [],
    maxTurns: 12,
    abortController: abort,
    env,
  },
});

input.push(
  userMsg(
    "Run the shell command `Start-Sleep 3; echo step N` (N = 1..5) using your shell tool FIVE times, " +
      "strictly one call at a time (never in parallel, never combined). Before each call, write one short sentence " +
      "saying what the latest user instructions say. Follow any newer user instruction immediately if one arrives."
  )
);

let steerSentAt = null;
let toolUses = 0;
let toolUsesAfterSteer = 0;
let resultCount = 0;
let steerSeenByModel = null;
const watchdog = setTimeout(() => {
  log("WATCHDOG: aborting after 180s");
  abort.abort();
}, 180_000);

try {
  for await (const msg of q) {
    const kind = msg.type + (msg.subtype ? `/${msg.subtype}` : "");
    if (msg.type === "assistant") {
      for (const b of msg.message?.content ?? []) {
        if (b.type === "text") {
          log(`assistant text: ${JSON.stringify(b.text.slice(0, 200))}`);
          if (steerSentAt && /PINEAPPLE/i.test(b.text) && !steerSeenByModel) steerSeenByModel = { at: ts(), resultsBefore: resultCount };
        } else if (b.type === "tool_use") {
          toolUses++;
          if (steerSentAt) toolUsesAfterSteer++;
          log(`assistant tool_use #${toolUses} ${b.name} ${JSON.stringify(b.input).slice(0, 120)}`);
          if (!steerSentAt) {
            steerSentAt = ts();
            input.push(userMsg("STEER: stop after the current step and reply only with the word PINEAPPLE", PRIORITY));
            log(`>>> STEER pushed into streaming input (priority=${PRIORITY})`);
          }
        } else log(`assistant ${b.type}`);
      }
    } else if (msg.type === "user") {
      const c = msg.message?.content;
      const desc = typeof c === "string" ? `text ${JSON.stringify(c.slice(0, 120))}` :
        (c ?? []).map((b) => b.type === "tool_result" ? `tool_result(${JSON.stringify(String(typeof b.content === "string" ? b.content : JSON.stringify(b.content)).slice(0, 60))})` : `${b.type}${b.text ? " " + JSON.stringify(b.text.slice(0, 120)) : ""}`).join(", ");
      log(`user ${msg.isSynthetic ? "(synthetic) " : ""}${msg.isReplay ? "(replay) " : ""}${desc}`);
    } else if (msg.type === "result") {
      resultCount++;
      log(`RESULT #${resultCount} subtype=${msg.subtype} turns=${msg.num_turns} cost=$${msg.total_cost_usd?.toFixed?.(4)} result=${JSON.stringify(String(msg.result ?? "").slice(0, 120))}`);
      if (resultCount >= 3) break;
      // Linger 10s after the first result: does the steer ALSO start a second turn?
      if (resultCount === 1) setTimeout(() => { log("linger over, ending input"); input.end(); abort.abort(); }, 10_000);
    } else {
      log(kind, msg.type === "system" && msg.subtype === "init" ? `model=${msg.model}` : JSON.stringify(msg).slice(0, 160));
    }
  }
} catch (e) {
  log("ERROR", e?.message ?? e);
} finally {
  clearTimeout(watchdog);
  input.end();
}

log("---- summary ----");
log(`priority=${PRIORITY} model=${MODEL} steerSentAt=${steerSentAt} toolUsesTotal=${toolUses} toolUsesAfterSteer=${toolUsesAfterSteer} results=${resultCount}`);
if (steerSeenByModel) {
  log(`PINEAPPLE at ${steerSeenByModel.at}, results before it: ${steerSeenByModel.resultsBefore}`);
  log(steerSeenByModel.resultsBefore === 0 ? "VERDICT: PASS (steer reached the running turn before its result)" : "VERDICT: FAIL (steer only processed after the turn's result)");
} else log("VERDICT: steer never acted on");
process.exit(0);
