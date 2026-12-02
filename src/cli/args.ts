/** `web-agent` command-line arguments (read with Node's built-in util.parseArgs). */

import { parseArgs as nodeParseArgs } from "util";

export interface CliOptions {
  /** A forced port (`--port N`); undefined = 3000, or the next free one. */
  port?: number;
  /** Open the browser once the server is up (`--no-open` = false). */
  open: boolean;
  help: boolean;
  version: boolean;
}

export const USAGE = `Usage: web-agent [options]

Starts web-agent for the current folder and opens it in your browser.

Options:
  --port <n>   Use this port (default: 3000, or the next free one)
  --no-open    Do not open the browser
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
  return {
    ...(values.port !== undefined ? { port: parsePort(values.port) } : {}),
    open: !values["no-open"],
    help: values.help ?? false,
    version: values.version ?? false,
  };
}
