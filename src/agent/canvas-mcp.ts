/**
 * Agent Layer: In-process Canvas MCP Server (live canvas, part ④)
 *
 * Exposes the Workspace Canvas tools to the Claude Agent SDK as an
 * in-process MCP server (`createSdkMcpServer`) — no extra process.
 *
 * ONE tool (rendering is the file+watcher pipeline — see canvas-watcher.ts
 * and the system prompt):
 *   run_js({code, box?}) — run code in the live canvas page (temporary)
 * `box` = a sub-agent box name; omitted = main.
 * Progress narration is the SDK's native event stream, not a tool, and
 * there is no blocking tool: the user's reply is the agent's next user
 * message (a new turn, or a steer into the running one).
 *
 * One server per query: `callerBox` is the agent dir of the query that
 * owns it ("main", or the box name of a box agent's own query) — run_js
 * uses it to keep a box agent inside its own box.
 *
 * Tool ids surface to the model as `mcp__canvas__<name>`.
 * It is always allowed (permission-store isCanvasTool) and included
 * via CANVAS_MCP_TOOL_NAMES in the SDK `allowedTools`.
 * run_js bounds itself (10s, run-js.ts).
 */

import { createSdkMcpServer, tool, type McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { RUN_JS_TOOL } from "./canvas-dispatcher";
import { MAIN_BOX } from "./box-names";

export interface CanvasToolExecutor {
  /** Executes a canvas tool for a session. `caller` = the calling agent's dir. */
  execute(sessionId: string, toolName: string, args: Record<string, unknown>, caller?: string): Promise<string>;
}

/** Result content blocks — structural subset of MCP CallToolResult. */
function textResult(text: string): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text }] };
}

export const RUN_JS_TOOL_DESCRIPTION =
  "Run JavaScript in the live canvas page the user is looking at, without reloading it. Use it for every small change or click on the current screen (update a number or text, toggle a class, hide or add an element, click one of the page's own non-submitting buttons) instead of re-editing the entry file, which reloads the whole page. `code` is the body of an async function: use `await`, and `return` a value. " +
  "Returns { ok, result, logs, error }: result = the awaited return value as JSON (DOM nodes become their outerHTML; capped at ~10 KB), logs = console output during the run, error = message + stack. " +
  "Runs in the session's page. Errors right away when no page is open. 10 s budget, which includes waiting for the newest saved page to load after a save; past it you get \"timed out\". " +
  "DOM changes are TEMPORARY: they live only in that page and are lost on reload, refresh, a move to another page, or your next save (every save fully reloads the page). To make a change stay, call canvas.setState({ key: value }) on a value the slide reads (useCanvasState / canvas.state): it updates the page without a reload and is saved to state.json. " +
  "It also reads the page (form values, layout sizes, what is visible). Never use it to click a submitting button or call submit()/submitForm(): that sends a user action as if the user did it. " +
  "If your latest save was rejected it returns that error: fix the file first. Box agents pass box: \"<name>\" (their own box only); the main agent may target main (omit box) or any box.";

export function createCanvasMcpServer(
  sessionId: string,
  executor: CanvasToolExecutor,
  callerBox: string = MAIN_BOX
): McpServerConfig {
  const dispatch = async (toolName: string, args: Record<string, unknown>) => {
    try {
      const output = await executor.execute(sessionId, toolName, args, callerBox);
      return textResult(output);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: `Error: ${message}` }], isError: true } as never;
    }
  };

  const tools = [
    tool(
      RUN_JS_TOOL,
      RUN_JS_TOOL_DESCRIPTION,
      {
        code: z.string().describe("Body of an async function run in the canvas page. `return` the value you want back."),
        box: z
          .string()
          .optional()
          .describe(
            "Target box. Omit for the main canvas. Box agents: your own box name (required). Main agent: any box name."
          ),
      },
      async (args) => dispatch(RUN_JS_TOOL, args as unknown as Record<string, unknown>)
    ),
  ];

  return createSdkMcpServer({
    name: "canvas",
    version: "1.0.0",
    // No `instructions`: the system prompt + tool descriptions say it all.
    alwaysLoad: true,
    tools,
  });
}

/** Single source of truth lives in permission-store (always-allow set). */
export { CANVAS_MCP_TOOL_NAMES } from "./permission-store";
