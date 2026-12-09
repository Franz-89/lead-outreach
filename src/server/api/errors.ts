import type { FastifyInstance } from 'fastify';
import { z, ZodError, type ZodType } from 'zod';
import { JiraAuthError, JiraError } from '../jira/client.js';
import { SetupError } from '../jira/setup.js';
import { SPACE_KEY_RE } from '../../shared/schemas.js';
import { HttpError } from './deps.js';

/** Parses with zod; a failure becomes a 400 through the error handler. */
export function parse<T>(schema: ZodType<T>, value: unknown): T {
  return schema.parse(value);
}

export const spaceKeyParams = z.object({ key: z.string().regex(SPACE_KEY_RE, 'invalid space key') });

export const ISSUE_KEY_RE = /^([A-Z][A-Z0-9_]+)-\d+$/;
export const issueKeyParams = z.object({ issueKey: z.string().regex(ISSUE_KEY_RE, 'invalid issue key') });

/** The space (Jira project) an issue key belongs to. */
export function spaceOfIssue(issueKey: string): string {
  const match = ISSUE_KEY_RE.exec(issueKey);
  if (!match) throw new HttpError(400, 'validation', 'invalid issue key');
  return match[1]!;
}

/**
 * One error handler for the whole API: validation is 400, our own errors carry their status, Jira problems
 * are 502, everything else is a bare 500. Never returns a stack trace, a request body or a zod `input`.
 */
export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'validation',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof SetupError) return reply.code(422).send({ error: 'setup', message: err.message });
    if (err instanceof JiraAuthError) return reply.code(502).send({ error: 'jira-auth', message: err.message });
    if (err instanceof JiraError && err.status === 404) return reply.code(404).send({ error: 'jira-not-found', message: err.message });
    if (err instanceof JiraError) return reply.code(502).send({ error: 'jira', message: err.message });
    const status = (err as { statusCode?: unknown }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      // Fastify's own client errors (malformed JSON, unsupported media type, ...). The message is dropped on
      // purpose: a JSON parse error quotes a piece of the body, which may hold a password.
      return reply.code(status).send({ error: 'bad-request', message: 'malformed request' });
    }
    // Logged without the stack and never with the request: bodies of setup routes carry secrets.
    console.error(`api error: ${err instanceof Error ? `${err.name}: ${err.message}` : 'unknown'}`);
    return reply.code(500).send({ error: 'internal', message: 'internal error' });
  });
}
