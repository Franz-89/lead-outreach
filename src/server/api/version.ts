import { readFileSync } from 'node:fs';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { hasLauncher, requestUpdateCheck } from '../update/launcher-ipc.js';
import { readUpdateStatus } from '../update/status.js';
import { HttpError, type ApiDeps } from './deps.js';
import { parse } from './errors.js';

const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };

const autoUpdateBody = z.strictObject({ enabled: z.boolean() });

const startedByLauncher = (): boolean => process.env.LEAD_OUTREACH_LAUNCHER === '1' && hasLauncher();

/** Version in use and the state of the automatic update (written by the launcher). */
export const versionRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get('/version', async () => ({
      version: pkg.version,
      launcher: startedByLauncher(),
      autoUpdate: deps.settings.load().autoUpdate,
      status: readUpdateStatus(),
    }));

    app.put('/settings/auto-update', async (req) => {
      const { enabled } = parse(autoUpdateBody, req.body);
      deps.settings.save({ ...deps.settings.load(), autoUpdate: enabled });
      return { autoUpdate: enabled };
    });

    app.post('/version/check', async () => {
      if (!startedByLauncher() || !requestUpdateCheck()) {
        throw new HttpError(409, 'no-launcher', 'L’app non è stata avviata dal programma di avvio: gli aggiornamenti si controllano solo avviandola con start.cmd.');
      }
      return { ok: true };
    });
  };
