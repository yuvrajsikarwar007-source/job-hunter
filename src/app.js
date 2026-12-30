import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JOB_STATUS } from './db.js';
import { collectJobs, normalizeJobUrl } from './collector.js';
import { tailorJob, tailorPendingJobs, loadMasterResumeFromDbOrFile } from './tailor.js';
import { createTelegramClient } from './telegram.js';
import { applyToJob, runApprovedQueue, loadProfileFromDbOrFile } from './applier.js';
import { createPipelineRunner } from './pipeline.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const DEFAULT_SCREENSHOTS_DIR = path.resolve(__dirname, '../data/screenshots');

function parseId(raw) {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function handleTransitionError(err, res) {
  if (err.code === 'NOT_FOUND') {
    return res.status(404).json({ error: err.message });
  }
  if (err.code === 'INVALID_TRANSITION') {
    return res.status(409).json({ error: err.message });
  }
  return res.status(500).json({ error: err.message });
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function createBasicAuthMiddleware({ user, password }) {
  return (req, res, next) => {
    if (req.path === '/api/health') return next();
    const header = String(req.headers.authorization || '');
    if (!header.startsWith('Basic ')) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Job Hunter"');
      return res.status(401).json({ error: 'Authentication required' });
    }
    let decoded = '';
    try {
      decoded = Buffer.from(header.slice(6), 'base64').toString('utf-8');
    } catch {
      res.setHeader('WWW-Authenticate', 'Basic realm="Job Hunter"');
      return res.status(401).json({ error: 'Invalid Authorization header' });
    }
    const sepIdx = decoded.indexOf(':');
    const reqUser = sepIdx >= 0 ? decoded.slice(0, sepIdx) : '';
    const reqPass = sepIdx >= 0 ? decoded.slice(sepIdx + 1) : '';
    if (!safeEqual(reqUser, user) || !safeEqual(reqPass, password)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Job Hunter"');
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    return next();
  };
}

/**
 * Create the Express application wired to the SQLite state machine and collector.
 */
export function createApp(dbApi, options = {}) {
  const app = express();
  const notifier = options.notifier || new EventEmitter();
  const telegram = options.telegram || createTelegramClient();
  const emitNotification = (notification) => {
    if (notification) notifier.emit('notify', notification);
  };
  const runCollect =
    options.collectFn ||
    (() =>
      collectJobs(dbApi, {
        ...(options.collectorOptions || {}),
        onNotify: emitNotification,
      }));
  const pipeline =
    options.pipeline ||
    createPipelineRunner(dbApi, {
      telegram,
      collectFn: options.collectFn ? () => options.collectFn() : undefined,
      collectorOptions: options.collectorOptions,
      tailorOptions: options.tailorOptions,
      applierOptions: options.applierOptions,
      onNotify: emitNotification,
    });

  app.use(express.json());

  const authUser = options.auth?.user ?? process.env.DASHBOARD_USER ?? 'admin';
  const authPassword = options.auth?.password ?? process.env.DASHBOARD_PASSWORD ?? '';
  if (String(authPassword).trim()) {
    app.use(createBasicAuthMiddleware({ user: authUser, password: String(authPassword) }));
  }

  app.use(express.static(PUBLIC_DIR));
  const screenshotsDir = options.applierOptions?.screenshotsDir || DEFAULT_SCREENSHOTS_DIR;
  app.use('/screenshots', express.static(screenshotsDir));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      stats: dbApi.getStats(),
      submittedToday:
        typeof dbApi.countSubmittedToday === 'function' ? dbApi.countSubmittedToday() : 0,
      dailyLimit: Math.max(1, Number(process.env.DAILY_APPLY_LIMIT) || 5),
    });
  });

  app.get('/api/jobs', (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const sort = req.query.sort === 'score' ? 'score' : 'recent';
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);

    if (status && !Object.values(JOB_STATUS).includes(status)) {
      return res.status(400).json({ error: `Unknown status: ${status}` });
    }

    const jobs = dbApi.listJobs({ status, search, sort, limit, offset });
    const stats = dbApi.getStats();
    res.json({ jobs, stats });
  });

  app.get('/api/jobs/:id', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid job id' });

    const job = dbApi.getJobById(id);
    if (!job) return res.status(404).json({ error: `Job ${id} not found` });

    res.json({ job });
  });

  app.post('/api/jobs', (req, res) => {
    const { url, company, title, location = '', description = '', matchScore = null } = req.body || {};
    if (!url || !company || !title) {
      return res.status(400).json({ error: 'url, company, and title are required' });
    }

    const created = dbApi.insertJob({
      url: normalizeJobUrl(String(url).trim()),
      source: 'Manual',
      company: String(company).trim(),
      title: String(title).trim(),
      location: String(location).trim(),
      description: String(description).trim(),
      matchScore: matchScore !== null ? Number(matchScore) : null,
      status: JOB_STATUS.AWAITING_APPROVAL,
    });

    if (!created.inserted) {
      const msg =
        created.reason === 'duplicate_company_title'
          ? 'A job with this company and title already exists'
          : 'A job with this URL already exists';
      return res.status(409).json({ error: msg, reason: created.reason });
    }

    res.status(201).json({ job: dbApi.getJobById(created.id) });
  });

  app.post('/api/collect', async (_req, res) => {
    try {
      const summary = await runCollect();
      res.json({ summary, stats: dbApi.getStats() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/jobs/:id/approve', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid job id' });

    try {
      const job = dbApi.transitionJob(id, JOB_STATUS.APPROVED, {
        note: req.body?.note || 'Approved by user',
      });
      res.json({ job, stats: dbApi.getStats() });
    } catch (err) {
      handleTransitionError(err, res);
    }
  });

  app.post('/api/jobs/:id/skip', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid job id' });

    try {
      const job = dbApi.transitionJob(id, JOB_STATUS.SKIPPED, {
        note: req.body?.note || 'Skipped by user',
      });
      res.json({ job, stats: dbApi.getStats() });
    } catch (err) {
      handleTransitionError(err, res);
    }
  });

  app.post('/api/jobs/:id/reopen', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid job id' });

    try {
      const job = dbApi.transitionJob(id, JOB_STATUS.AWAITING_APPROVAL, {
        note: 'Reopened for approval',
      });
      res.json({ job, stats: dbApi.getStats() });
    } catch (err) {
      handleTransitionError(err, res);
    }
  });

  app.post('/api/jobs/:id/pause', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid job id' });

    const issueNote = String(req.body?.issueNote || '').trim();
    if (!issueNote) {
      return res.status(400).json({ error: 'issueNote is required when pausing' });
    }

    try {
      const job = dbApi.transitionJob(id, JOB_STATUS.PAUSED_ON_ISSUE, {
        issueNote,
        screenshotPath: req.body?.screenshotPath || null,
        note: issueNote,
      });
      const notification = dbApi.createNotification({
        type: 'PAUSED_ON_ISSUE',
        title: `Action needed: ${job.title}`,
        message: `${job.company} — ${issueNote}`,
        jobId: job.id,
      });
      emitNotification(notification);
      if (telegram.isConfigured()) {
        telegram.sendIssueAlert(job, dbApi).catch((err) => {
          console.error(`[Telegram] Issue alert failed for job ${job.id}:`, err.message);
        });
      }
      res.json({ job, notification, stats: dbApi.getStats() });
    } catch (err) {
      handleTransitionError(err, res);
    }
  });

  app.post('/api/jobs/:id/resume', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid job id' });

    const userResolution = String(req.body?.userResolution || '').trim();
    if (!userResolution) {
      return res.status(400).json({ error: 'userResolution is required to resume' });
    }

    try {
      let savedQa = null;
      if (req.body?.saveToQa && req.body?.questionPattern) {
        savedQa = dbApi.upsertQa(String(req.body.questionPattern), userResolution);
      }

      const job = dbApi.transitionJob(id, JOB_STATUS.READY_TO_RESUME, {
        userResolution,
        note: `Resolved: ${userResolution}`,
      });
      res.json({ job, savedQa, stats: dbApi.getStats() });
    } catch (err) {
      handleTransitionError(err, res);
    }
  });

  app.post('/api/jobs/:id/submitted', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid job id' });

    try {
      const job = dbApi.transitionJob(id, JOB_STATUS.SUBMITTED, {
        note: req.body?.note || 'Application submitted',
      });
      res.json({ job, stats: dbApi.getStats() });
    } catch (err) {
      handleTransitionError(err, res);
    }
  });

  app.get('/api/telegram/status', (_req, res) => {
    res.json({ configured: telegram.isConfigured() });
  });

  app.post('/api/jobs/:id/tailor', async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid job id' });

    try {
      const result = await tailorJob(dbApi, id, options.tailorOptions);
      let telegramResult = { sent: false, reason: 'Telegram not configured' };

      if (telegram.isConfigured() && req.body?.sendToTelegram !== false) {
        telegramResult = await telegram.sendJobForApproval(result.job);
      }

      const notification = dbApi.createNotification({
        type: 'RESUME_TAILORED',
        title: `Tailored PDF ready: ${result.job.title}`,
        message: result.tailorSummary,
        jobId: result.job.id,
      });
      emitNotification(notification);

      res.json({ ...result, telegram: telegramResult, stats: dbApi.getStats() });
    } catch (err) {
      handleTransitionError(err, res);
    }
  });

  app.post('/api/tailor-pending', async (req, res) => {
    try {
      const summary = await tailorPendingJobs(dbApi, options.tailorOptions);
      let telegramSent = 0;

      if (telegram.isConfigured() && req.body?.sendToTelegram !== false) {
        for (const job of summary.jobs) {
          const sent = await telegram.sendJobForApproval(job);
          if (sent.sent) telegramSent += 1;
        }
      }

      if (summary.tailored > 0) {
        const notification = dbApi.createNotification({
          type: 'RESUMES_TAILORED',
          title: `Tailored ${summary.tailored} resume PDF${summary.tailored === 1 ? '' : 's'}`,
          message: telegramSent
            ? `Sent ${telegramSent} to Telegram for Approve / Skip`
            : 'Ready to preview and approve in the dashboard',
          jobId: summary.jobs[0]?.id ?? null,
        });
        emitNotification(notification);
      }

      res.json({ summary, telegramSent, stats: dbApi.getStats() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/jobs/:id/send-telegram', async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid job id' });

    if (!telegram.isConfigured()) {
      return res.status(400).json({
        error: 'Telegram is not configured. Copy .env.example to .env and set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.',
      });
    }

    const job = dbApi.getJobById(id);
    if (!job) return res.status(404).json({ error: `Job ${id} not found` });

    try {
      const result = await telegram.sendJobForApproval(job);
      res.json({ result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/jobs/:id/resume', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid job id' });

    const job = dbApi.getJobById(id);
    if (!job) return res.status(404).json({ error: `Job ${id} not found` });
    if (!job.resume_path || !fs.existsSync(job.resume_path)) {
      return res.status(404).json({ error: 'Tailored PDF not generated yet for this job' });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${path.basename(job.resume_path)}"`
    );
    fs.createReadStream(job.resume_path).pipe(res);
  });

  app.get('/api/qa', (_req, res) => {
    res.json({ items: dbApi.listQa() });
  });

  const handleApplyNotify = ({ job, notification }) => {
    emitNotification(notification);
    if (job?.status === JOB_STATUS.PAUSED_ON_ISSUE && telegram.isConfigured()) {
      telegram.sendIssueAlert(job, dbApi).catch((err) => {
        console.error(`[Telegram] Issue alert failed for job ${job.id}:`, err.message);
      });
    }
  };

  app.post('/api/pipeline/run', async (req, res) => {
    try {
      const summary = await pipeline.run({
        autoCollect: req.body?.autoCollect,
        autoTailor: req.body?.autoTailor,
        autoApply: req.body?.autoApply,
        dryRun: req.body?.dryRun,
      });
      res.json({ summary, stats: dbApi.getStats() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/jobs/:id/apply', async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid job id' });

    try {
      const dryRun =
        req.body?.dryRun !== undefined
          ? Boolean(req.body.dryRun)
          : process.env.DRY_RUN !== 'false';
      const dailyLimit = Math.max(
        1,
        Number(options.applierOptions?.dailyLimit ?? process.env.DAILY_APPLY_LIMIT) || 5
      );
      if (!dryRun && !req.body?.ignoreDailyLimit && typeof dbApi.countSubmittedToday === 'function') {
        const submittedToday = dbApi.countSubmittedToday();
        if (submittedToday >= dailyLimit) {
          return res.status(429).json({
            error: `Daily application limit reached (${submittedToday}/${dailyLimit}). Try again tomorrow or raise DAILY_APPLY_LIMIT in .env.`,
            submittedToday,
            dailyLimit,
          });
        }
      }
      const result = await applyToJob(dbApi, id, {
        ...(options.applierOptions || {}),
        dryRun,
        onNotify: handleApplyNotify,
      });
      res.json({ result, stats: dbApi.getStats() });
    } catch (err) {
      handleTransitionError(err, res);
    }
  });

  app.post('/api/apply-approved', async (req, res) => {
    try {
      const dryRun =
        req.body?.dryRun !== undefined
          ? Boolean(req.body.dryRun)
          : process.env.DRY_RUN !== 'false';
      const limit = Math.min(20, Math.max(1, Number(req.body?.limit) || 5));
      const summary = await runApprovedQueue(dbApi, {
        ...(options.applierOptions || {}),
        dryRun,
        limit,
        onNotify: handleApplyNotify,
      });
      res.json({ summary, stats: dbApi.getStats() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/qa', (req, res) => {
    const { questionPattern, answer } = req.body || {};
    if (!questionPattern || !answer) {
      return res.status(400).json({ error: 'questionPattern and answer are required' });
    }
    const item = dbApi.upsertQa(String(questionPattern), String(answer));
    res.status(201).json({ item });
  });

  app.delete('/api/qa/:id', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid qa id' });
    const deleted = dbApi.deleteQa(id);
    if (!deleted) return res.status(404).json({ error: `Q&A item ${id} not found` });
    res.json({ deleted, items: dbApi.listQa() });
  });

  app.get('/api/settings/profile', (_req, res) => {
    try {
      const profile = loadProfileFromDbOrFile(dbApi, options.applierOptions?.profilePath);
      const source = dbApi.getAppData('profile') ? 'database' : 'file';
      res.json({ profile, source });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/settings/profile', (req, res) => {
    const profile = req.body?.profile;
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
      return res.status(400).json({ error: 'profile object is required' });
    }
    const saved = dbApi.setAppData('profile', profile);
    res.json({ profile: saved, source: 'database' });
  });

  app.get('/api/settings/resume', (_req, res) => {
    try {
      const resume = loadMasterResumeFromDbOrFile(dbApi, options.tailorOptions?.masterResumePath);
      const source = dbApi.getAppData('master_resume') ? 'database' : 'file';
      res.json({ resume, source });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/settings/resume', (req, res) => {
    const resume = req.body?.resume;
    if (!resume || typeof resume !== 'object' || Array.isArray(resume) || !String(resume.name || '').trim()) {
      return res.status(400).json({ error: 'resume object with a non-empty name is required' });
    }
    const saved = dbApi.setAppData('master_resume', resume);
    res.json({ resume: saved, source: 'database' });
  });

  app.post('/api/db/backup', (_req, res) => {
    try {
      const result = dbApi.backupDatabase(null, { force: true });
      res.json({ backup: result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/notifications', (req, res) => {
    const unreadOnly = req.query.unread === 'true';
    res.json(dbApi.listNotifications({ unreadOnly }));
  });

  app.post('/api/notifications/read-all', (_req, res) => {
    res.json(dbApi.markAllNotificationsRead());
  });

  app.post('/api/notifications/:id/read', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid notification id' });
    const item = dbApi.markNotificationRead(id);
    if (!item) return res.status(404).json({ error: 'Notification not found' });
    res.json({ item, ...dbApi.listNotifications() });
  });

  app.get('/api/notifications/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const send = (event, data) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send('connected', dbApi.listNotifications());

    const onNotify = (notification) => {
      send('notification', {
        notification,
        ...dbApi.listNotifications(),
      });
    };

    const heartbeat = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 25000);

    notifier.on('notify', onNotify);
    req.on('close', () => {
      clearInterval(heartbeat);
      notifier.off('notify', onNotify);
    });
  });

  return app;
}
