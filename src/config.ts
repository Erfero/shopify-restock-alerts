import { z } from 'zod';

/**
 * Every setting comes from the environment and is validated once at boot.
 * If something is missing or malformed the process refuses to start, and the
 * error message lists the variable names only (never their values, which may be secrets).
 */
const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    SHOPIFY_API_KEY: z.string().min(1),
    SHOPIFY_API_SECRET: z.string().min(1),
    SHOPIFY_API_VERSION: z
      .string()
      .regex(/^\d{4}-(01|04|07|10)$/, 'expected a stable version like 2026-10')
      .default('2026-10'),
    DATABASE_PATH: z.string().default('./data/restock.sqlite'),
    TOKEN_ENCRYPTION_KEY: z.string().regex(/^[0-9a-f]{64}$/i, 'must be 32 bytes encoded as 64 hex chars'),
    MAIL_PROVIDER: z.enum(['outbox', 'resend']).default('outbox'),
    RESEND_API_KEY: z.string().optional(),
    MAIL_FROM: z.string().default('Restock Alerts <alerts@example.com>'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    WORKER_POLL_MS: z.coerce.number().int().positive().default(1000),
    RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(15 * 60_000),
  })
  .superRefine((env, ctx) => {
    if (env.MAIL_PROVIDER === 'resend' && !env.RESEND_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['RESEND_API_KEY'], message: 'required when MAIL_PROVIDER=resend' });
    }
  });

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`Invalid environment: ${details}`);
  }
  return parsed.data;
}
