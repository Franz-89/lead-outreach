/** The port the app listens on when PORT is not set. */
export const DEFAULT_PORT = 4780;

/** The port from the PORT environment variable, else the default (also for an invalid value). */
export function appPort(): number {
  const port = Number(process.env.PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
}

/** Base URL of the local app, as links in events and webhooks show it. */
export function appBaseUrl(): string {
  return `http://127.0.0.1:${appPort()}`;
}
