import { pino, type Logger } from 'pino';

export type { Logger };

/**
 * Structured JSON logs (one line per event) so they can be searched by
 * shop, requestId, webhookId or jobId when diagnosing a production issue.
 * Secrets and raw e-mail addresses are redacted at the logger level, so a
 * careless `log.info({ shop })` call cannot leak them.
 */
export function createLogger(level: string): Logger {
  return pino({
    level,
    base: { service: 'restock-alerts' },
    redact: {
      paths: [
        'accessToken',
        'refreshToken',
        'sessionToken',
        'email',
        '*.accessToken',
        '*.refreshToken',
        '*.email',
        'headers.authorization',
        'headers["x-shopify-access-token"]',
      ],
      censor: '[redacted]',
    },
  });
}

/** j***@example.com - enough to recognise a subscriber in logs without storing PII in them. */
export function maskEmail(email: string): string {
  const [user = '', domain = ''] = email.split('@');
  return `${user.slice(0, 1)}***@${domain}`;
}
