/** `web-agent` command-line arguments. */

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

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === "") throw new CliArgError("--port needs a number, e.g. --port 3001");
  if (!/^\d+$/.test(raw)) throw new CliArgError(`Invalid port "${raw}": use a whole number 1-65535`);
  const port = Number(raw);
  if (port < 1 || port > 65535) throw new CliArgError(`Invalid port "${raw}": use a whole number 1-65535`);
  return port;
}

/** Parses `process.argv.slice(2)`. Unknown arguments are errors. */
export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { open: true, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" || arg === "-p") {
      opts.port = parsePort(argv[++i]);
    } else if (arg.startsWith("--port=")) {
      opts.port = parsePort(arg.slice("--port=".length));
    } else if (arg === "--no-open") {
      opts.open = false;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--version" || arg === "-v") {
      opts.version = true;
    } else {
      throw new CliArgError(`Unknown argument "${arg}"\n\n${USAGE}`);
    }
  }
  return opts;
}
