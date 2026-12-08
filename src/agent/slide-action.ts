/**
 * Agent Layer: Slide Action → user message
 *
 * There is no blocking canvas tool: a click / form submit on a canvas (main
 * or a box) reaches its agent as a plain user message — a new turn when the
 * agent is idle, a steer into its running turn when busy. This builds that
 * message text, with the canvas size the agent renders into (what wait()
 * used to report).
 */

import { readAttachmentPaths, withAttachments } from "@/shared/attachments";

export interface SlideActionPayload {
  action?: unknown;
  form_data?: Record<string, unknown>;
  prompt?: unknown;
  [key: string]: unknown;
}

export interface SlideViewport {
  width: number;
  height: number;
  hidden?: boolean;
}

const RESERVED = new Set(["action", "form_data", "prompt", "request", "text"]);

function sizeNote(viewport: SlideViewport | undefined, box: boolean): string {
  if (!viewport) return "";
  const label = box ? "box" : "canvas";
  return ` (${label} ${viewport.width}x${viewport.height}${box && viewport.hidden ? ", hidden" : ""})`;
}

/**
 * The user message for a slide action, or undefined when there is nothing
 * to send ("abort" / empty action).
 *  - welcome_prompt → the typed prompt itself (+ "Attached:" block for
 *    form_data.attachments, the paths the welcome box uploaded)
 *  - otherwise → `[Slide Action: <action>] <prompt | form JSON | extras JSON>` + size
 *    (+ the same "Attached:" block when submitForm uploaded files)
 */
export function slideActionPrompt(
  payload: SlideActionPayload,
  viewport?: SlideViewport,
  opts: { box?: boolean } = {}
): string | undefined {
  const action = String(payload.action ?? "");
  if (!action || action === "abort") return undefined;
  const form = payload.form_data;
  const read = readAttachmentPaths(form?.attachments);
  const paths = Array.isArray(read) ? read : [];
  if (action === "welcome_prompt") {
    const text = withAttachments(String(form?.prompt ?? ""), paths);
    if (text) return text;
  }

  const size = sizeNote(viewport, opts.box === true);
  const custom = payload.prompt ?? form?.prompt;
  if (custom) return withAttachments(`[Slide Action: ${action}]${size} ${String(custom)}`, paths);
  if (form) return withAttachments(`[Slide Action: ${action}]${size} ${JSON.stringify(form)}`, paths);
  if (typeof payload.text === "string" && payload.text.trim()) {
    return `[Slide Action: ${action}]${size} ${payload.text}`;
  }
  const extras = Object.fromEntries(Object.entries(payload).filter(([k]) => !RESERVED.has(k)));
  if (Object.keys(extras).length > 0) return `[Slide Action: ${action}]${size} ${JSON.stringify(extras)}`;
  return `[Slide Action: ${action}]${size}`;
}
