import { monitor } from './db/monitor.js';
import { createApp } from './server.js';
import { logger } from './lib/logger.js';
import { closePools } from './db/pool.js';
import { expireSweep, firmsWithExpiredProposals } from './db/proposals.js';

const port = Number(process.env.PORT ?? 8080);

// Optional Sentry (spec 2.1: already a dependency).
if (process.env.SENTRY_DSN) {
  const Sentry = await import('@sentry/node');
  Sentry.init({
    sendDefaultPii: false,
    beforeSend(event) {
      delete event.request;
      delete event.breadcrumbs;
      delete event.extra;
      return event;
    },
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV ?? 'development',
  });
}

if (
  process.env.NODE_ENV === 'production' &&
  (!process.env.READ_DATABASE_URL ||
    !process.env.WRITE_DATABASE_URL ||
    process.env.READ_DATABASE_URL === process.env.WRITE_DATABASE_URL ||
    (process.env.MCP_KEY_PEPPER?.length ?? 0) < 32)
)
  throw Error('separate role URLs and production pepper required');
const app = createApp();
const server = app.listen(port, () => {
  logger.info({ port }, 'kairos-partner-mcp listening');
});

server.headersTimeout = 15000;
server.requestTimeout = 30000;
// Expiry sweeper job (spec 5.4): every 5 minutes, set past-due pending
// proposals to expired and write an audit row per proposal.
const SWEEP_INTERVAL_MS = Number(process.env.SWEEP_INTERVAL_MS ?? 5 * 60 * 1000);
const runSweep = async (): Promise<void> => {
  try {
    const firmIds = await firmsWithExpiredProposals();
    for (const firmId of firmIds) {
      const rows = await expireSweep(firmId);
      await monitor(firmId).catch(() => logger.error({ firmId }, 'monitor failed'));
      if (rows.length > 0) logger.info({ firmId, expired: rows.length }, 'proposal expiry sweep');
    }
  } catch (err) {
    logger.error({ err }, 'proposal expiry sweep failed');
  }
};
const sweeper = setInterval(() => {
  void runSweep();
}, SWEEP_INTERVAL_MS);
sweeper.unref();
void runSweep();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    logger.info({ sig }, 'shutting down');
    server.close(() => {
      void closePools().then(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
