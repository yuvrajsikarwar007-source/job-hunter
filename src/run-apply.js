import { createDatabase } from './db.js';
import { runApprovedQueue } from './applier.js';
import { createTelegramClient } from './telegram.js';

const dbApi = createDatabase();
const telegram = createTelegramClient();

try {
  const dryRun = process.argv.includes('--submit') ? false : undefined;
  const summary = await runApprovedQueue(dbApi, {
    dryRun,
    onNotify: ({ job }) => {
      if (job.status === 'PAUSED_ON_ISSUE' && telegram.isConfigured()) {
        telegram.sendIssueAlert(job, dbApi).catch((err) => {
          console.error(`[Telegram] Issue alert failed for job ${job.id}:`, err.message);
        });
      }
    },
  });
  console.log('Application runner complete:', JSON.stringify(summary, null, 2));
} finally {
  dbApi.close();
}
