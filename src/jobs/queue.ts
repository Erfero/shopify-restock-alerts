import { isUniqueViolation, type Db } from '../db/database.js';
import { errorMessage, isPermanent, TransientError } from '../errors.js';

/**
 * A small durable job queue stored in the same database as the data.
 *
 * Why not process webhooks inline? Shopify waits 5 seconds at most for our 200,
 * and an Admin API call or an e-mail provider can be slow or down. The webhook
 * handler only records the event and enqueues a job (same transaction), then answers.
 * The worker does the slow work and can retry it safely.
 *
 * Lifecycle: pending -> running -> done
 *                          |-> pending again (transient error, with backoff)
 *                          |-> dead (permanent error, or max attempts reached)
 */

export type JobType = 'restock.check' | 'notify.send' | 'reconcile.shop' | 'compliance' | 'maintenance.cleanup';
export type JobStatus = 'pending' | 'running' | 'done' | 'dead';

export interface Job {
  id: number;
  type: JobType;
  shop: string;
  payload: Record<string, unknown>;
  dedupeKey: string | null;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  runAt: number;
  lastError: string | null;
}

export interface EnqueueInput {
  type: JobType;
  shop: string;
  payload?: Record<string, unknown>;
  /** At most one pending job per key (see the partial unique index). */
  dedupeKey?: string;
  delayMs?: number;
  maxAttempts?: number;
}

export type FailureOutcome = { status: 'retry'; runAt: number } | { status: 'dead' } | { status: 'superseded' };

export interface QueueOptions {
  now: () => number;
  random: () => number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

const DEFAULT_MAX_ATTEMPTS = 8;

/**
 * Exponential backoff with jitter: 2s, 4s, 8s ... capped at 30 min, then a random
 * point in the upper half of that window. The jitter spreads retries out, so a
 * provider that comes back up is not hit by every queued job at the same second.
 */
export function computeBackoff(attempt: number, random: () => number, baseMs = 2000, maxMs = 30 * 60_000): number {
  const window = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(window / 2 + random() * (window / 2));
}

function toJob(row: Record<string, unknown>): Job {
  return {
    id: Number(row.id),
    type: String(row.type) as JobType,
    shop: String(row.shop),
    payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
    dedupeKey: row.dedupe_key === null ? null : String(row.dedupe_key),
    status: String(row.status) as JobStatus,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    runAt: Number(row.run_at),
    lastError: row.last_error === null ? null : String(row.last_error),
  };
}

export function createQueue(db: Db, options: QueueOptions) {
  const { now, random, baseDelayMs = 2000, maxDelayMs = 30 * 60_000 } = options;

  return {
    /** Returns false when an identical job (same dedupe key) is already waiting. */
    enqueue(input: EnqueueInput): boolean {
      const t = now();
      const result = db
        .prepare(
          `INSERT INTO jobs (type, shop, payload, dedupe_key, status, attempts, max_attempts, run_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`,
        )
        .run(
          input.type,
          input.shop,
          JSON.stringify(input.payload ?? {}),
          input.dedupeKey ?? null,
          input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
          t + (input.delayMs ?? 0),
          t,
          t,
        );
      return Number(result.changes) > 0;
    },

    /**
     * Atomically picks the oldest due job and marks it running.
     * (With PostgreSQL and several workers: SELECT ... FOR UPDATE SKIP LOCKED.)
     */
    claimNext(): Job | null {
      const t = now();
      const row = db
        .prepare(
          `UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_at = ?, updated_at = ?
           WHERE id = (SELECT id FROM jobs WHERE status = 'pending' AND run_at <= ? ORDER BY run_at, id LIMIT 1)
           RETURNING *`,
        )
        .get(t, t, t);
      return row ? toJob(row) : null;
    },

    complete(jobId: number): void {
      db.prepare(`UPDATE jobs SET status = 'done', locked_at = NULL, last_error = NULL, updated_at = ? WHERE id = ?`).run(
        now(),
        jobId,
      );
    },

    fail(job: Job, error: unknown): FailureOutcome {
      const t = now();
      const message = errorMessage(error).slice(0, 1000);

      if (isPermanent(error) || job.attempts >= job.maxAttempts) {
        db.prepare(`UPDATE jobs SET status = 'dead', locked_at = NULL, last_error = ?, updated_at = ? WHERE id = ?`).run(
          message,
          t,
          job.id,
        );
        return { status: 'dead' };
      }

      const hinted = error instanceof TransientError ? (error.retryAfterMs ?? 0) : 0;
      const runAt = t + Math.max(hinted, computeBackoff(job.attempts, random, baseDelayMs, maxDelayMs));
      try {
        db.prepare(
          `UPDATE jobs SET status = 'pending', run_at = ?, locked_at = NULL, last_error = ?, updated_at = ? WHERE id = ?`,
        ).run(runAt, message, t, job.id);
        return { status: 'retry', runAt };
      } catch (updateError) {
        // A newer job with the same dedupe key is already pending: it will do the same
        // work with fresher data, so this one can stop here.
        if (!isUniqueViolation(updateError)) throw updateError;
        db.prepare(`UPDATE jobs SET status = 'done', locked_at = NULL, last_error = ?, updated_at = ? WHERE id = ?`).run(
          `superseded by a newer pending job (${message})`,
          t,
          job.id,
        );
        return { status: 'superseded' };
      }
    },

    /** Crash recovery: a job left "running" by a process that died is put back in the queue. */
    releaseStale(olderThanMs: number): number {
      const stale = db
        .prepare(`SELECT * FROM jobs WHERE status = 'running' AND locked_at < ?`)
        .all(now() - olderThanMs)
        .map(toJob);
      for (const job of stale) this.fail(job, new TransientError('worker stopped while running the job'));
      return stale.length;
    },

    /** Manual replay of a dead job from the admin. Scoped by shop. */
    retryDead(shop: string, jobId: number): boolean {
      try {
        const result = db
          .prepare(
            `UPDATE jobs SET status = 'pending', attempts = 0, run_at = ?, last_error = NULL, updated_at = ?
             WHERE id = ? AND shop = ? AND status = 'dead'`,
          )
          .run(now(), now(), jobId, shop);
        return Number(result.changes) > 0;
      } catch (error) {
        if (isUniqueViolation(error)) return false; // the same work is already pending
        throw error;
      }
    },

    get(jobId: number): Job | null {
      const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
      return row ? toJob(row) : null;
    },

    list(filter: { shop?: string; status?: JobStatus; type?: JobType } = {}): Job[] {
      return db
        .prepare(
          `SELECT * FROM jobs
           WHERE (:shop IS NULL OR shop = :shop) AND (:status IS NULL OR status = :status) AND (:type IS NULL OR type = :type)
           ORDER BY id`,
        )
        .all({ shop: filter.shop ?? null, status: filter.status ?? null, type: filter.type ?? null })
        .map(toJob);
    },

    countsByStatus(shop?: string): Record<JobStatus, number> {
      const counts: Record<JobStatus, number> = { pending: 0, running: 0, done: 0, dead: 0 };
      const rows = db
        .prepare('SELECT status, COUNT(*) AS n FROM jobs WHERE (:shop IS NULL OR shop = :shop) GROUP BY status')
        .all({ shop: shop ?? null });
      for (const row of rows) counts[String(row.status) as JobStatus] = Number(row.n);
      return counts;
    },

    nextRunAt(): number | null {
      const row = db.prepare(`SELECT MIN(run_at) AS next FROM jobs WHERE status = 'pending'`).get();
      return row?.next === null || row?.next === undefined ? null : Number(row.next);
    },

    purgeDoneOlderThan(timestamp: number): number {
      return Number(db.prepare(`DELETE FROM jobs WHERE status = 'done' AND updated_at < ?`).run(timestamp).changes);
    },

    deleteByShop(shop: string): number {
      return Number(db.prepare('DELETE FROM jobs WHERE shop = ?').run(shop).changes);
    },
  };
}

export type Queue = ReturnType<typeof createQueue>;
