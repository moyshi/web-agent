/** Port picking: 3000, or the next free port; a forced port must be free. */

import net from "net";

export const DEFAULT_PORT = 3000;
/** How many ports after the start port are tried before giving up. */
export const PORT_SCAN_LIMIT = 100;

/**
 * Probes one host. "busy" = something holds it; "unavailable" = this host
 * has no such address (e.g. no IPv6), which does not make the port busy.
 */
function probe(port: number, host: string): Promise<"free" | "busy" | "unavailable"> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE" || err.code === "EACCES") resolve("busy");
      else if (err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT") resolve("unavailable");
      else reject(err);
    });
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve("free"));
    });
  });
}

/**
 * Whether nothing listens on `port`, on loopback or on all interfaces, for
 * IPv4 and IPv6. Each is probed separately: Windows lets `0.0.0.0` bind
 * while `127.0.0.1` is taken, so one probe is not enough.
 */
export async function isPortFree(port: number): Promise<boolean> {
  for (const host of ["127.0.0.1", "0.0.0.0", "::1", "::"]) {
    if ((await probe(port, host)) === "busy") return false;
  }
  return true;
}

export class PortError extends Error {}

/**
 * The port to serve on. `forced` (from `--port`) is used as is or is an
 * error when busy; otherwise the first free port from `start` upward.
 */
export async function pickPort(
  opts: { forced?: number; start?: number; limit?: number } = {},
  isFree: (port: number) => Promise<boolean> = isPortFree
): Promise<number> {
  if (opts.forced !== undefined) {
    if (await isFree(opts.forced)) return opts.forced;
    throw new PortError(`Port ${opts.forced} is already in use.`);
  }
  const start = opts.start ?? DEFAULT_PORT;
  const limit = opts.limit ?? PORT_SCAN_LIMIT;
  for (let port = start; port < start + limit && port <= 65535; port++) {
    if (await isFree(port)) return port;
  }
  throw new PortError(`No free port in ${start}-${Math.min(start + limit - 1, 65535)}. Use --port <n>.`);
}
