/**
 * Error taxonomy used by the job queue to decide what happens next.
 *
 * - TransientError: the same call may succeed later (network, 429, 5xx, throttling).
 *   The job is retried with exponential backoff.
 * - PermanentError: retrying cannot help (bad input, deleted resource, missing scope).
 *   The job goes straight to the dead-letter state so a human can look at it.
 * - ShopifyAuthError: a PermanentError where the shop must re-authenticate
 *   (app uninstalled, refresh token revoked or expired).
 *
 * Any other error (a bug, an unexpected payload) is treated as transient:
 * it is retried, and lands in the dead-letter state if it keeps failing.
 */
export class TransientError extends Error {
  override name = 'TransientError';
  constructor(
    message: string,
    readonly retryAfterMs?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class PermanentError extends Error {
  override name = 'PermanentError';
}

export class ShopifyAuthError extends PermanentError {
  override name = 'ShopifyAuthError';
}

export function isPermanent(error: unknown): boolean {
  return error instanceof PermanentError;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
