import { collectJobs } from './collector.js';
import { tailorPendingJobs } from './tailor.js';
import { runApprovedQueue } from './applier.js';

/**
 * Create a mutex-guarded end-to-end pipeline runner:
 * collect -> tailor -> (optional Telegram send) -> (optional apply queue).
 */
export function createPipelineRunner(dbApi, options = {}) {
  let activePromise = null;

  const emit = (notification) => {
    if (notification) options.onNotify?.(notification);
  };

  async function execute(runOptions = {}) {
    const env = runOptions.env || process.env;
    const autoCollect =
      runOptions.autoCollect !== undefined
        ? Boolean(runOptions.autoCollect)
        : env.AUTO_COLLECT !== 'false';
    const autoTailor =
      runOptions.autoTailor !== undefined
        ? Boolean(runOptions.autoTailor)
        : env.AUTO_TAILOR !== 'false';
    const autoApply =
      runOptions.autoApply !== undefined
        ? Boolean(runOptions.autoApply)
        : env.AUTO_APPLY === 'true';
    const dryRun =
      runOptions.dryRun !== undefined
        ? Boolean(runOptions.dryRun)
        : env.DRY_RUN !== 'false';

    const collectFn =
      options.collectFn || ((opts) => collectJobs(dbApi, opts));
    const tailorFn =
      options.tailorFn || ((opts) => tailorPendingJobs(dbApi, opts));
    const applyFn =
      options.applyFn || ((opts) => runApprovedQueue(dbApi, opts));
    const telegram = options.telegram || null;

    const result = {
      collect: null,
      tailor: null,
      telegramSent: 0,
      apply: null,
    };

    if (autoCollect) {
      result.collect = await collectFn({
        ...(options.collectorOptions || {}),
        onNotify: emit,
      });
    }

    if (autoTailor) {
      result.tailor = await tailorFn({
        ...(options.tailorOptions || {}),
      });

      if (result.tailor?.tailored > 0) {
        if (telegram?.isConfigured?.()) {
          for (const job of result.tailor.jobs || []) {
            try {
              const sent = await telegram.sendJobForApproval(job);
              if (sent?.sent) result.telegramSent += 1;
            } catch (err) {
              console.error(`[Pipeline] Telegram send failed for job ${job.id}:`, err.message);
            }
          }
        }

        const notification = dbApi.createNotification({
          type: 'RESUMES_TAILORED',
          title: `Tailored ${result.tailor.tailored} resume PDF${result.tailor.tailored === 1 ? '' : 's'}`,
          message: result.telegramSent
            ? `Sent ${result.telegramSent} to Telegram for Approve / Skip`
            : 'Ready to review in http://localhost:' + (env.PORT || 3000),
          jobId: result.tailor.jobs?.[0]?.id ?? null,
        });
        emit(notification);
      }
    }

    if (autoApply) {
      const limit = Math.min(20, Math.max(1, Number(env.DAILY_APPLY_LIMIT) || 5));
      result.apply = await applyFn({
        ...(options.applierOptions || {}),
        dryRun,
        limit,
        onNotify: ({ job, notification }) => {
          emit(notification);
          if (job?.status === 'PAUSED_ON_ISSUE' && telegram?.isConfigured?.()) {
            telegram.sendIssueAlert(job, dbApi).catch((err) => {
              console.error(`[Pipeline] Telegram issue alert failed for job ${job.id}:`, err.message);
            });
          }
        },
      });
    }

    return result;
  }

  function run(runOptions = {}) {
    if (activePromise) {
      return Promise.resolve({ skipped: true, reason: 'Pipeline already running' });
    }

    activePromise = execute(runOptions).finally(() => {
      activePromise = null;
    });
    return activePromise;
  }

  return {
    run,
    isRunning: () => Boolean(activePromise),
  };
}
