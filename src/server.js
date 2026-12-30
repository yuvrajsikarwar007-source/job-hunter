import { EventEmitter } from 'node:events';
import { createDatabase } from './db.js';
import { loadSourcesConfig } from './collector.js';
import { createApp } from './app.js';
import { createTelegramClient } from './telegram.js';
import { createPipelineRunner } from './pipeline.js';
import { sendMacNotification } from './notifier.js';
import { loadProfile } from './applier.js';
import { loadMasterResume } from './tailor.js';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const dbApi = createDatabase();

// Seed profile & master_resume into local jobs.db once so personal data lives strictly in SQLite
if (!dbApi.getAppData('profile')) {
  try {
    dbApi.setAppData('profile', loadProfile());
    console.log('[DB] Seeded profile into local SQLite database');
  } catch (err) {
    console.warn('[DB] Could not seed profile:', err.message);
  }
}
if (!dbApi.getAppData('master_resume')) {
  try {
    dbApi.setAppData('master_resume', loadMasterResume());
    console.log('[DB] Seeded master_resume into local SQLite database');
  } catch (err) {
    console.warn('[DB] Could not seed master_resume:', err.message);
  }
}

try {
  const backup = dbApi.backupDatabase();
  if (backup.created) console.log('[DB] Created daily backup:', backup.backupPath);
} catch (err) {
  console.warn('[DB] Startup backup failed:', err.message);
}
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
    const backup = dbApi.backupDatabase();
    if (backup.created) console.log(`[${label}] Created daily DB backup:`, backup.backupPath);
  } catch (err) {
    console.warn(`[${label}] Daily DB backup failed:`, err.message);
  }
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

const isLocalHost = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
const hasDashboardAuth = Boolean(String(process.env.DASHBOARD_PASSWORD || '').trim());
if (hasDashboardAuth) {
  console.log('[Security] Basic Auth enabled for dashboard & API');
} else if (!isLocalHost) {
  console.warn(
    `[Security] WARNING: Server bound to ${HOST} without DASHBOARD_PASSWORD set! Set DASHBOARD_PASSWORD in .env before exposing beyond localhost.`
  );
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
