import { createApp } from './server.js';
import { logger } from './lib/logger.js';
import { closePools } from './db/pool.js';

const port = Number(process.env.PORT ?? 8080);

// Optional Sentry (spec 2.1: already a dependency).
if (process.env.SENTRY_DSN) {
  const Sentry = await import('@sentry/node');
  Sentry.init({ dsn: process.env.SENTRY_DSN, environment: process.env.NODE_ENV ?? 'development' });
}

const app = createApp();
const server = app.listen(port, () => {
  logger.info({ port }, 'kairos-partner-mcp listening');
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    logger.info({ sig }, 'shutting down');
    server.close(() => {
      void closePools().then(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
