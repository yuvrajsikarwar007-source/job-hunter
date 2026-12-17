import { createDatabase } from './db.js';
import { tailorPendingJobs } from './tailor.js';
import { createTelegramClient } from './telegram.js';

const dbApi = createDatabase();
const telegram = createTelegramClient();

try {
  const summary = await tailorPendingJobs(dbApi);
  console.log(`Tailored ${summary.tailored}/${summary.processed} pending jobs.`);

  if (telegram.isConfigured()) {
    for (const job of summary.jobs) {
      await telegram.sendJobForApproval(job);
    }
    console.log(`Sent ${summary.jobs.length} jobs to Telegram for Approve/Skip.`);
  } else {
    console.log('Telegram not configured (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env to send).');
  }
} finally {
  dbApi.close();
}
