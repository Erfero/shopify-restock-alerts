import type { Repositories } from '../db/repositories.js';
import { PermanentError, TransientError } from '../errors.js';

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /**
   * Same key = same e-mail. If the worker crashes after the provider accepted the e-mail
   * but before we saved "notified", the retry reuses the key and the provider does not
   * send it a second time.
   */
  idempotencyKey: string;
}

export interface Mailer {
  send(message: EmailMessage): Promise<{ id: string }>;
}

/** Development / demo provider: e-mails land in the outbox_emails table. */
export function createOutboxMailer(repos: Repositories): Mailer {
  return {
    async send(message) {
      const { id } = repos.outbox.insert({
        idempotencyKey: message.idempotencyKey,
        recipient: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
      });
      return { id: `outbox_${id}` };
    },
  };
}

/** Resend keeps idempotency keys for 24 hours, which covers our whole retry window. */
export function createResendMailer(options: { apiKey: string; from: string; fetch: typeof fetch }): Mailer {
  return {
    async send(message) {
      let response: Response;
      try {
        response = await options.fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': message.idempotencyKey,
          },
          body: JSON.stringify({ from: options.from, to: [message.to], subject: message.subject, html: message.html, text: message.text }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch (error) {
        throw new TransientError('mail provider unreachable', undefined, { cause: error });
      }
      if (response.status === 429 || response.status >= 500) {
        throw new TransientError(`mail provider HTTP ${response.status}`);
      }
      if (!response.ok) {
        // 4xx: invalid address, unverified sender, idempotency key reused with another payload...
        throw new PermanentError(`mail provider rejected the e-mail (HTTP ${response.status})`);
      }
      const body = (await response.json()) as { id: string };
      return { id: body.id };
    },
  };
}
