import type { Logger } from '../logger.js';
import type { JobHandler } from './handlers.js';
import type { JobType, Queue } from './queue.js';

/**
 * Runs jobs one at a time. Every log line carries jobId, jobType, shop and attempt,
 * so the whole story of one webhook can be followed in the logs.
 */
export function createWorker(deps: {
  queue: Queue;
  handlers: Record<JobType, JobHandler>;
  logger: Logger;
  pollMs: number;
}) {
  const { queue, handlers, logger, pollMs } = deps;
  let timer: NodeJS.Timeout | undefined;
  let stopped = true;
  let current: Promise<boolean> = Promise.resolve(false);

  async function runOnce(): Promise<boolean> {
    const job = queue.claimNext();
    if (!job) return false;

    const log = logger.child({ jobId: job.id, jobType: job.type, shop: job.shop, attempt: job.attempts });
    const started = Date.now();
    try {
      await handlers[job.type](job, log);
      queue.complete(job.id);
      log.debug({ ms: Date.now() - started }, 'job done');
    } catch (error) {
      const outcome = queue.fail(job, error);
      const details = { err: error, outcome: outcome.status, ...('runAt' in outcome ? { retryAt: new Date(outcome.runAt).toISOString() } : {}) };
      if (outcome.status === 'dead') log.error(details, 'job moved to dead-letter state');
      else log.warn(details, 'job failed, will retry');
    }
    return true;
  }

  async function tick(): Promise<void> {
    if (stopped) return;
    current = runOnce();
    const didWork = await current.catch((error: unknown) => {
      logger.error({ err: error }, 'worker loop error');
      return false;
    });
    if (!stopped) timer = setTimeout(tick, didWork ? 0 : pollMs);
  }

  return {
    runOnce,

    /** Runs every job that is due now (used by tests and the demo). */
    async drain(maxJobs = 1000): Promise<number> {
      let count = 0;
      while (count < maxJobs && (await runOnce())) count++;
      return count;
    },

    start(): void {
      if (!stopped) return;
      stopped = false;
      void tick();
    },

    /** Graceful shutdown: stop polling and let the current job finish. */
    async stop(): Promise<void> {
      stopped = true;
      if (timer) clearTimeout(timer);
      await current.catch(() => undefined);
    },
  };
}

export type Worker = ReturnType<typeof createWorker>;
