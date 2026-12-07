import type { FastifyInstance } from 'fastify';

/** Where the Vite dev server of `npm run dev` listens; its origin is allowed outside production only. */
export const VITE_DEV_PORT = 5173;

export interface LocalOnlyOptions {
  /** The port the app listens on. */
  port: number;
  /** In production only the app's own origin is accepted; otherwise the Vite dev server's is too. */
  production: boolean;
}

const HOSTNAMES = ['127.0.0.1', 'localhost'];

/** The `Host` header values and the `Origin` values accepted for the given ports. */
export function allowedLocal(ports: number[]): { hosts: Set<string>; origins: Set<string> } {
  const hosts = new Set<string>();
  const origins = new Set<string>();
  for (const port of ports) {
    for (const name of HOSTNAMES) {
      hosts.add(`${name}:${port}`);
      origins.add(`http://${name}:${port}`);
    }
  }
  return { hosts, origins };
}

/**
 * Refuses (403) every request that does not come from this PC's own pages or tools: `Host` must be
 * `127.0.0.1:{port}` or `localhost:{port}` (defeats DNS rebinding) and an `Origin`, when present, must be the
 * app's own origin (defeats a web page that tries to command the app from the browser). Registered as the first
 * hook of the app, so it covers the API, /mcp and the static UI alike. Clients that are not browsers send no
 * Origin and pass with the right Host.
 */
export function registerLocalOnly(app: FastifyInstance, options: LocalOnlyOptions): void {
  const { hosts, origins } = allowedLocal(options.production ? [options.port] : [options.port, VITE_DEV_PORT]);
  app.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host?.toLowerCase();
    const origin = req.headers.origin;
    if (host === undefined || !hosts.has(host) || (origin !== undefined && !origins.has(origin.toLowerCase()))) {
      return reply.code(403).send({ error: 'forbidden', message: 'Richiesta rifiutata: l’app risponde solo a questo PC' });
    }
    return undefined;
  });
}
