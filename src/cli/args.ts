/** `web-agent` command-line arguments (read with Node's built-in util.parseArgs). */

import { parseArgs as nodeParseArgs } from "util";

/** "auto" = default, "force" = --portless, "off" = --no-portless (see portless.ts decidePortless). */
export type PortlessFlag = "auto" | "force" | "off";

export interface CliOptions {
  /**
   * A forced port (`--port N`). Under portless: the app's internal port
   * behind http://web-agent.localhost (undefined = first free from 4000).
   * Without: the served port (undefined = 3000, or the next free one).
   */
  port?: number;
  portless: PortlessFlag;
  /** Open the browser once the server is up (`--no-open` = false). */
  open: boolean;
  help: boolean;
  version: boolean;
}

export const USAGE = `Usage: web-agent [options]

Starts web-agent for the current folder and opens it in your browser at
http://web-agent.localhost (through portless, included; needs Node 24+).
When portless cannot run: http://127.0.0.1:3000 (or the next free port).
Only one web-agent runs at a time.

Options:
  --portless     Use portless (an error if it cannot run)
  --no-portless  Never use portless: http://127.0.0.1:3000+
  --port <n>     The app's port: without portless the URL's port; with portless
                 the internal port behind http://web-agent.localhost (default: 4000+)
  --no-open      Do not open the browser
  -v, --version  Print the version
  -h, --help     Show this help`;

export class CliArgError extends Error {}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new CliArgError(`Invalid port "${raw}": use a whole number 1-65535`);
  const port = Number(raw);
  if (port < 1 || port > 65535) throw new CliArgError(`Invalid port "${raw}": use a whole number 1-65535`);
  return port;
}

/** Parses `process.argv.slice(2)`. Unknown arguments are errors. */
export function parseArgs(argv: string[]): CliOptions {
  let values;
  try {
    ({ values } = nodeParseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        port: { type: "string", short: "p" },
        portless: { type: "boolean" },
        "no-portless": { type: "boolean" },
        "no-open": { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    }));
  } catch (err) {
    // ERR_PARSE_ARGS_*: unknown option, missing value, stray argument.
    const code = (err as NodeJS.ErrnoException).code ?? "";
    if (code.startsWith("ERR_PARSE_ARGS_")) throw new CliArgError(`${(err as Error).message}\n\n${USAGE}`);
    throw err;
  }
  if (values.portless && values["no-portless"]) {
    throw new CliArgError(`--portless and --no-portless cannot be used together.\n\n${USAGE}`);
  }
  return {
    ...(values.port !== undefined ? { port: parsePort(values.port) } : {}),
    portless: values.portless ? "force" : values["no-portless"] ? "off" : "auto",
    open: !values["no-open"],
    help: values.help ?? false,
    version: values.version ?? false,
  };
}
