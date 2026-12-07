import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { buildApp } from './app.js';

const port = Number(process.env.PORT ?? 4780);
const host = '127.0.0.1';

const app = await buildApp({});

if (process.env.NODE_ENV === 'production') {
  await app.register(fastifyStatic, {
    root: fileURLToPath(new URL('../web', import.meta.url)),
  });
}

await app.listen({ host, port });
console.log(`Lead Outreach listening on http://${host}:${port}`);
