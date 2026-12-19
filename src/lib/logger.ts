import pino from 'pino';

/**
 * Structured logs (spec 2.1). Keys and secrets are never logged; only key_id
 * appears (spec 4.3).
 */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'kairos-partner-mcp' },
  redact: {
    paths: [
      'req.headers.authorization',
      'key.secret',
      'secret',
      'secret_hash',
      'pepper',
      'password',
    ],
    censor: '[redacted]',
  },
});
