import type { FastifyInstance } from 'fastify';

/** Where the Vite dev server of `npm run dev` listens. */
export const VITE_DEV_PORT = 5173;

/** Set to `1` by the `dev` and `dev:mock` scripts only. Nothing else (not NODE_ENV) enables the dev exception. */
export const DEV_FLAG = 'LEAD_OUTREACH_DEV';

export interface LocalOnlyOptions {
  /** The port the app listens on. */
  port: number;
  /**
   * Explicit dev mode (`LEAD_OUTREACH_DEV=1`): the Origin of the Vite dev server is accepted too. The Host is
   * never relaxed: the Vite proxy uses `changeOrigin`, so the API always sees Host `127.0.0.1:{port}`.
   */
  dev: boolean;
}

const HOSTNAMES = ['127.0.0.1', 'localhost'];

/** The `Host` header values and the `Origin` values accepted for the given ports. */
export function allowedLocal(port: number, originPorts: number[] = [port]): { hosts: Set<string>; origins: Set<string> } {
  const hosts = new Set<string>();
  const origins = new Set<string>();
  for (const name of HOSTNAMES) {
    hosts.add(`${name}:${port}`);
    for (const p of originPorts) origins.add(`http://${name}:${p}`);
  }
  return { hosts, origins };
}

/**
 * Refuses (403) every request that does not come from this PC's own pages or tools: `Host` must be
 * `127.0.0.1:{port}` or `localhost:{port}` (defeats DNS rebinding) and an `Origin`, when present, must be the
 * app's own origin (and `Sec-Fetch-Site: cross-site` is refused; this defeats a web page that tries to command the app from the browser). Registered as the first
 * hook of the app, so it covers the API, /mcp and the static UI alike. Clients that are not browsers send no
 * Origin and pass with the right Host.
 */
export function registerLocalOnly(app: FastifyInstance, options: LocalOnlyOptions): void {
  const { hosts, origins } = allowedLocal(options.port, options.dev ? [options.port, VITE_DEV_PORT] : [options.port]);
  app.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host?.toLowerCase();
    const origin = req.headers.origin;
    // Browsers say so themselves when a page of another site sends the request.
    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite === 'cross-site' || host === undefined || !hosts.has(host) || (origin !== undefined && !origins.has(origin.toLowerCase()))) {
      return reply.code(403).send({ error: 'forbidden', message: 'Richiesta rifiutata: l’app risponde solo a questo PC' });
    }
    return undefined;
  });
}
