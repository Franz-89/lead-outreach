import type { FastifyInstance } from 'fastify';
import type { ApiDeps } from './deps.js';
import { conversationRoutes } from './conversations.js';
import { draftRoutes } from './drafts.js';
import { installErrorHandler } from './errors.js';
import { leadRoutes } from './leads.js';
import { healthRoutes } from './health.js';
import { queueRoutes } from './queue.js';
import { settingsRoutes } from './settings.js';
import { setupRoutes } from './setup.js';
import { spaceRoutes } from './spaces.js';
import { templateRoutes } from './templates.js';
import { versionRoutes } from './version.js';
import { webhookRoutes } from './webhooks.js';

/** Registers every JSON route under `/api`. */
export async function registerApi(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  installErrorHandler(app);
  for (const routes of [
    setupRoutes,
    spaceRoutes,
    conversationRoutes,
    leadRoutes,
    draftRoutes,
    queueRoutes,
    templateRoutes,
    healthRoutes,
    settingsRoutes,
    webhookRoutes,
    versionRoutes,
  ]) {
    await app.register(routes(deps), { prefix: '/api' });
  }
}
