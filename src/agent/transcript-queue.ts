/**
 * Claude Code's own record of queued user messages, read from the
 * session's JSONL (getSessionMessages drops these lines):
 *
 *   {"type":"queue-operation","operation":"enqueue","content":"…","timestamp":…}
 *   {"type":"queue-operation","operation":"dequeue",…}          ← taken as a turn (no content)
 *   {"type":"queue-operation","operation":"remove","content":"…",
 *     "reason":"absorbed_mid_turn","commandUuid":"…"}            ← folded into the running turn
 *   {"type":"attachment","attachment":{"type":"queued_command","prompt":"…",
 *     "source_uuid":"…","commandMode":"prompt"},"uuid":"…"}      ← where a folded one was delivered
 *
 * Every message is enqueued; one sent while a tool runs (a steer) stays
 * queued until the tool ends. A rebuilt Activity history therefore shows:
 *  - each delivered steer (queued_command attachment) as a user message at
 *    its delivery point — the transcript has no user line for it;
 *  - each enqueue not yet taken (no dequeue / remove / delivery) as a user
 *    message marked waiting, at the end.
 * Task notifications (content starting with "<") are queued the same way;
 * they are tracked for matching but never shown.
 */

/** A steer Claude Code folded into a running turn. */
export interface DeliveredSteer {
  /** 0-based JSONL line of its queued_command attachment. */
  line: number;
  text: string;
  timestamp?: string;
  /** The command uuid = the uuid web-agent stamped on the pushed message. */
  commandUuid?: string;
  /** The attachment line's own uuid (getSessionMessages may return it as a user message). */
  entryUuid?: string;
}

/** A queued user message Claude Code has not taken yet. */
export interface PendingQueued {
  text: string;
  timestamp?: string;
}

export interface TranscriptQueue {
  /** message uuid → 0-based JSONL line (orders delivered steers among messages). */
  lineOf: Map<string, number>;
  delivered: DeliveredSteer[];
  pending: PendingQueued[];
}

export const EMPTY_QUEUE: TranscriptQueue = { lineOf: new Map(), delivered: [], pending: [] };

interface Entry {
  type?: unknown;
  uuid?: unknown;
  timestamp?: unknown;
  operation?: unknown;
  content?: unknown;
  commandUuid?: unknown;
  isMeta?: unknown;
  message?: { content?: unknown };
  attachment?: { type?: unknown; prompt?: unknown; source_uuid?: unknown; commandMode?: unknown };
}

/** How far a dequeue looks ahead for the user line it turned into. */
const DEQUEUE_LOOKAHEAD = 50;

const isShown = (text: string) => !text.trimStart().startsWith("<");

/** The plain text of a transcript `user` line (string content or text blocks; none for tool results). */
function userLineText(e: Entry): string | undefined {
  if (e.type !== "user" || e.isMeta) return undefined;
  const c = e.message?.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c) || c.some((b) => b?.type === "tool_result")) return undefined;
  const text = c
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n");
  return text || undefined;
}

export function parseTranscriptQueue(jsonl: string): TranscriptQueue {
  const entries: Array<Entry | undefined> = jsonl.split(/\r?\n/).map((line) => {
    if (!line.trim()) return undefined;
    try {
      return JSON.parse(line) as Entry;
    } catch {
      return undefined; // partial line (mid-write)
    }
  });

  const lineOf = new Map<string, number>();
  const delivered: DeliveredSteer[] = [];
  let pending: Array<PendingQueued & { line: number }> = [];
  /** User lines a dequeue already accounted for. */
  const claimed = new Set<number>();

  const takeByText = (text: string): boolean => {
    const at = pending.findIndex((p) => p.text === text);
    if (at === -1) return false;
    pending = pending.filter((_, i) => i !== at);
    return true;
  };

  entries.forEach((e, line) => {
    if (!e) return;
    if (typeof e.uuid === "string") lineOf.set(e.uuid, line);
    const timestamp = typeof e.timestamp === "string" ? e.timestamp : undefined;

    if (e.type === "queue-operation") {
      if (e.operation === "enqueue" && typeof e.content === "string") {
        pending.push({ text: e.content, timestamp, line });
      } else if (e.operation === "remove" && typeof e.content === "string") {
        takeByText(e.content);
      } else if (e.operation === "dequeue" && pending.length > 0) {
        // No content: the user line it became (just after it) names it;
        // else the oldest queued message.
        let named = false;
        for (let k = line + 1; k < Math.min(entries.length, line + 1 + DEQUEUE_LOOKAHEAD); k++) {
          const next = entries[k];
          if (next?.type === "queue-operation" && next.operation === "dequeue") break;
          const text = next ? userLineText(next) : undefined;
          if (text !== undefined) {
            claimed.add(k);
            named = takeByText(text);
            break;
          }
        }
        if (!named) pending = pending.slice(1);
      }
      return;
    }

    const att = e.type === "attachment" ? e.attachment : undefined;
    if (att?.type === "queued_command" && typeof att.prompt === "string") {
      takeByText(att.prompt);
      if (isShown(att.prompt) && (att.commandMode === undefined || att.commandMode === "prompt")) {
        delivered.push({
          line,
          text: att.prompt,
          timestamp,
          ...(typeof att.source_uuid === "string" ? { commandUuid: att.source_uuid } : {}),
          ...(typeof e.uuid === "string" ? { entryUuid: e.uuid } : {}),
        });
      }
      return;
    }

    // A queued message that became a normal user line is no longer queued.
    const text = userLineText(e);
    if (text !== undefined && !claimed.has(line)) takeByText(text);
  });

  return {
    lineOf,
    delivered,
    pending: pending.filter((p) => isShown(p.text)).map(({ text, timestamp }) => ({ text, timestamp })),
  };
}
