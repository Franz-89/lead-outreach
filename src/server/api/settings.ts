import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { ApiDeps } from './deps.js';
import { parse } from './errors.js';

const aiBody = z.strictObject({ provider: z.enum(['claude', 'codex']) });

/** Local settings as the UI may see them: what is configured, never any secret. */
export const settingsRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get('/settings', async () => {
      const settings = deps.settings.load();
      return {
        machine: deps.machine,
        jira: settings.jira
          ? { ...settings.jira, credentialsStored: (await deps.secrets.get('jira-token')) !== null }
          : null,
        ai: settings.ai,
        mailboxes: await Promise.all(
          settings.mailboxes.map(async (m) => ({ ...m, credentialsStored: (await deps.secrets.get(`mailbox:${m.address}`)) !== null })),
        ),
      };
    });

    app.put('/settings/ai', async (req) => {
      const ai = parse(aiBody, req.body);
      deps.settings.save({ ...deps.settings.load(), ai });
      return { ai };
    });
  };
