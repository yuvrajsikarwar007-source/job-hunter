import { EventEmitter } from 'node:events';
import { createDatabase } from './db.js';
import { collectJobs, loadSourcesConfig } from './collector.js';
import { createApp } from './app.js';
import { createTelegramClient } from './telegram.js';

const PORT = Number(process.env.PORT) || 3000;
const dbApi = createDatabase();
const notifier = new EventEmitter();
const telegram = createTelegramClient();
const app = createApp(dbApi, { notifier, telegram });

const emitNotification = (notification) => {
  if (notification) notifier.emit('notify', notification);
};

async function runScheduledCollect(label) {
  try {
    const summary = await collectJobs(dbApi, {
      onNotify: emitNotification,
    });
    console.log(`[${label}] Collected jobs:`, {
      fetched: summary.fetched,
      matched: summary.matched,
      inserted: summary.inserted,
      duplicates: summary.duplicates,
      errors: summary.errors,
    });
  } catch (err) {
    console.error(`[${label}] Collection error:`, err.message);
  }
}

const telegramPoller = telegram.startPoller(dbApi, { onNotify: emitNotification });
if (telegram.isConfigured()) {
  console.log('[Telegram] Approval bot poller active');
}

const server = app.listen(PORT, () => {
  console.log(`Job Hunter server running at http://localhost:${PORT}`);
});

const config = loadSourcesConfig();
const intervalMinutes = Number(config.collectIntervalMinutes) || 60;
const timer = setInterval(() => runScheduledCollect('Scheduler'), intervalMinutes * 60 * 1000);
timer.unref();

function shutdown() {
  clearInterval(timer);
  telegramPoller.stop();
  server.close(() => {
    dbApi.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
