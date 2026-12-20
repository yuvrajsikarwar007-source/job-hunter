import { EventEmitter } from 'node:events';
import { createDatabase } from './db.js';
import { loadSourcesConfig } from './collector.js';
import { createApp } from './app.js';
import { createTelegramClient } from './telegram.js';
import { createPipelineRunner } from './pipeline.js';
import { sendMacNotification } from './notifier.js';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const dbApi = createDatabase();
const notifier = new EventEmitter();
const telegram = createTelegramClient();

const emitNotification = (notification) => {
  if (!notification) return;
  notifier.emit('notify', notification);
  sendMacNotification({
    title: notification.title,
    message: notification.message,
  });
};

const pipeline = createPipelineRunner(dbApi, {
  telegram,
  onNotify: emitNotification,
});

const app = createApp(dbApi, { notifier, telegram, pipeline });

async function runScheduledPipeline(label) {
  try {
    const summary = await pipeline.run();
    if (summary?.skipped) {
      console.log(`[${label}] Skipped:`, summary.reason);
      return;
    }
    console.log(`[${label}] Pipeline complete:`, {
      collected: summary.collect
        ? {
            fetched: summary.collect.fetched,
            matched: summary.collect.matched,
            inserted: summary.collect.inserted,
            duplicates: summary.collect.duplicates,
            errors: summary.collect.errors,
          }
        : 'disabled',
      tailored: summary.tailor ? `${summary.tailor.tailored}/${summary.tailor.processed}` : 'disabled',
      telegramSent: summary.telegramSent,
      applied: summary.apply ? summary.apply.processed : 'disabled',
    });
  } catch (err) {
    console.error(`[${label}] Pipeline error:`, err.message);
  }
}

const telegramPoller = telegram.startPoller(dbApi, { onNotify: emitNotification });
if (telegram.isConfigured()) {
  console.log('[Telegram] Approval bot poller active');
} else {
  console.log('[Local] Telegram not configured — using local dashboard + macOS notifications');
}

const server = app.listen(PORT, HOST, () => {
  console.log(`Job Hunter server running at http://${HOST}:${PORT}`);
  if (process.env.RUN_PIPELINE_ON_START !== 'false') {
    runScheduledPipeline('Startup');
  }
});

const config = loadSourcesConfig();
const intervalMinutes = Number(config.collectIntervalMinutes) || 60;
const timer = setInterval(() => runScheduledPipeline('Scheduler'), intervalMinutes * 60 * 1000);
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
