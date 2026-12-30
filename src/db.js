import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB_PATH = path.resolve(__dirname, '../data/jobs.db');

export const JOB_STATUS = Object.freeze({
  DISCOVERED: 'DISCOVERED',
  AWAITING_APPROVAL: 'AWAITING_APPROVAL',
  APPROVED: 'APPROVED',
  SKIPPED: 'SKIPPED',
  PAUSED_ON_ISSUE: 'PAUSED_ON_ISSUE',
  READY_TO_RESUME: 'READY_TO_RESUME',
  READY_TO_SUBMIT: 'READY_TO_SUBMIT',
  SUBMITTED: 'SUBMITTED',
});

const ALLOWED_TRANSITIONS = Object.freeze({
  [JOB_STATUS.DISCOVERED]: [JOB_STATUS.AWAITING_APPROVAL, JOB_STATUS.SKIPPED],
  [JOB_STATUS.AWAITING_APPROVAL]: [JOB_STATUS.APPROVED, JOB_STATUS.SKIPPED],
  [JOB_STATUS.APPROVED]: [JOB_STATUS.READY_TO_SUBMIT, JOB_STATUS.PAUSED_ON_ISSUE, JOB_STATUS.SUBMITTED, JOB_STATUS.SKIPPED],
  [JOB_STATUS.PAUSED_ON_ISSUE]: [JOB_STATUS.READY_TO_RESUME, JOB_STATUS.SKIPPED],
  [JOB_STATUS.READY_TO_RESUME]: [JOB_STATUS.READY_TO_SUBMIT, JOB_STATUS.PAUSED_ON_ISSUE, JOB_STATUS.SUBMITTED, JOB_STATUS.SKIPPED],
  [JOB_STATUS.READY_TO_SUBMIT]: [JOB_STATUS.READY_TO_SUBMIT, JOB_STATUS.PAUSED_ON_ISSUE, JOB_STATUS.SUBMITTED, JOB_STATUS.SKIPPED],
  [JOB_STATUS.SKIPPED]: [JOB_STATUS.AWAITING_APPROVAL],
  [JOB_STATUS.SUBMITTED]: [],
});

/**
 * Open and initialize the SQLite database with jobs, job_events, and qa_memory tables.
 */
export function createDatabase(dbPath = process.env.DB_PATH || DEFAULT_DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT UNIQUE NOT NULL,
      source TEXT NOT NULL,
      company TEXT NOT NULL,
      title TEXT NOT NULL,
      location TEXT DEFAULT '',
      description TEXT DEFAULT '',
      match_score INTEGER DEFAULT NULL,
      resume_path TEXT DEFAULT NULL,
      tailor_summary TEXT DEFAULT NULL,
      cover_letter TEXT DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'DISCOVERED',
      issue_note TEXT DEFAULT NULL,
      user_resolution TEXT DEFAULT NULL,
      screenshot_path TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS job_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      note TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS qa_memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question_pattern TEXT UNIQUE NOT NULL,
      answer TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      job_id INTEGER DEFAULT NULL,
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS app_data (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
    CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(is_read, id);
  `);

  const jobColumns = db.prepare(`PRAGMA table_info(jobs)`).all();
  if (!jobColumns.some((col) => col.name === 'tailor_summary')) {
    db.exec(`ALTER TABLE jobs ADD COLUMN tailor_summary TEXT DEFAULT NULL;`);
  }
  if (!jobColumns.some((col) => col.name === 'cover_letter')) {
    db.exec(`ALTER TABLE jobs ADD COLUMN cover_letter TEXT DEFAULT NULL;`);
  }

  function normalizeIdentityPart(value = '') {
    return String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function normalizeCompanyName(company = '') {
    return normalizeIdentityPart(company)
      .replace(/\b(inc|incorporated|llc|llp|ltd|limited|pvt|private|corp|corporation|co|company)\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  const findByCompanyTitleStmt = db.prepare(
    `SELECT id, company, title FROM jobs WHERE lower(company) = lower(?) AND lower(title) = lower(?) LIMIT 1`
  );

  const insertJobStmt = db.prepare(`
    INSERT OR IGNORE INTO jobs (url, source, company, title, location, description, match_score, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertEventStmt = db.prepare(`
    INSERT INTO job_events (job_id, from_status, to_status, note)
    VALUES (?, ?, ?, ?)
  `);

  const getJobStmt = db.prepare(`SELECT * FROM jobs WHERE id = ?`);

  function findDuplicateByCompanyTitle(company, title) {
    const normCompany = normalizeCompanyName(company);
    const normTitle = normalizeIdentityPart(title);
    if (!normCompany || !normTitle) return null;

    const exact = findByCompanyTitleStmt.get(company.trim(), title.trim());
    if (exact) return exact;

    const firstToken = normCompany.split(' ')[0];
    const candidates = db
      .prepare(`SELECT id, company, title FROM jobs WHERE lower(company) LIKE ?`)
      .all(`%${firstToken}%`);
    return (
      candidates.find(
        (row) =>
          normalizeCompanyName(row.company) === normCompany &&
          normalizeIdentityPart(row.title) === normTitle
      ) || null
    );
  }

  function insertJob({
    url,
    source,
    company,
    title,
    location = '',
    description = '',
    matchScore = null,
    status = JOB_STATUS.AWAITING_APPROVAL,
    dedupeCompanyTitle = true,
  }) {
    if (dedupeCompanyTitle && findDuplicateByCompanyTitle(company, title)) {
      return { inserted: false, id: null, reason: 'duplicate_company_title' };
    }

    const result = insertJobStmt.run(
      url,
      source,
      company,
      title,
      location,
      description,
      matchScore,
      status
    );

    if (result.changes === 0) {
      return { inserted: false, id: null, reason: 'duplicate_url' };
    }

    const id = Number(result.lastInsertRowid);
    insertEventStmt.run(id, null, status, `Collected from ${source}`);
    return { inserted: true, id };
  }

  function getJobById(id) {
    const job = getJobStmt.get(id);
    if (!job) return null;
    const events = db
      .prepare(`SELECT * FROM job_events WHERE job_id = ? ORDER BY id DESC`)
      .all(id);
    return { ...job, events };
  }

  function listJobs({ status = '', search = '', sort = 'recent', limit = 50, offset = 0 } = {}) {
    const clauses = [];
    const params = [];

    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }

    if (search) {
      clauses.push('(title LIKE ? OR company LIKE ? OR location LIKE ?)');
      const q = `%${search}%`;
      params.push(q, q, q);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const orderBy =
      sort === 'score'
        ? 'COALESCE(match_score, -1) DESC, updated_at DESC, id DESC'
        : 'updated_at DESC, id DESC';
    const rows = db
      .prepare(
        `SELECT id, url, source, company, title, location, match_score, resume_path, tailor_summary, cover_letter, status,
                issue_note, user_resolution, screenshot_path, created_at, updated_at
         FROM jobs
         ${where}
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);

    return rows;
  }

  function getStats() {
    const counts = Object.fromEntries(
      Object.values(JOB_STATUS).map((status) => [status, 0])
    );
    const rows = db
      .prepare(`SELECT status, COUNT(*) AS count FROM jobs GROUP BY status`)
      .all();

    let total = 0;
    for (const row of rows) {
      counts[row.status] = Number(row.count);
      total += Number(row.count);
    }
    return { total, byStatus: counts };
  }

  function transitionJob(id, nextStatus, details = {}) {
    const existing = getJobStmt.get(id);
    if (!existing) {
      const err = new Error(`Job ${id} not found`);
      err.code = 'NOT_FOUND';
      throw err;
    }

    const allowed = ALLOWED_TRANSITIONS[existing.status] || [];
    if (!allowed.includes(nextStatus)) {
      const err = new Error(
        `Invalid status transition: ${existing.status} -> ${nextStatus}`
      );
      err.code = 'INVALID_TRANSITION';
      throw err;
    }

    const issueNote =
      details.issueNote !== undefined
        ? details.issueNote
        : nextStatus === JOB_STATUS.READY_TO_RESUME
          ? existing.issue_note
          : null;

    const userResolution =
      details.userResolution !== undefined
        ? details.userResolution
        : existing.user_resolution;

    const screenshotPath =
      details.screenshotPath !== undefined
        ? details.screenshotPath
        : existing.screenshot_path;

    db.prepare(
      `UPDATE jobs
       SET status = ?,
           issue_note = ?,
           user_resolution = ?,
           screenshot_path = ?,
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(nextStatus, issueNote, userResolution, screenshotPath, id);

    const eventNote = details.note || details.issueNote || details.userResolution || '';
    insertEventStmt.run(id, existing.status, nextStatus, eventNote);

    return getJobById(id);
  }

  function upsertQa(questionPattern, answer) {
    const normalized = questionPattern.trim();
    db.prepare(
      `INSERT INTO qa_memory (question_pattern, answer, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(question_pattern) DO UPDATE SET
         answer = excluded.answer,
         updated_at = datetime('now')`
    ).run(normalized, answer.trim());

    return db
      .prepare(`SELECT * FROM qa_memory WHERE question_pattern = ?`)
      .get(normalized);
  }

  function listQa() {
    return db
      .prepare(`SELECT * FROM qa_memory ORDER BY updated_at DESC, id DESC`)
      .all();
  }

  function deleteQa(id) {
    const existing = db.prepare(`SELECT * FROM qa_memory WHERE id = ?`).get(id);
    if (!existing) return null;
    db.prepare(`DELETE FROM qa_memory WHERE id = ?`).run(id);
    return existing;
  }

  function getAppData(key, fallback = null) {
    const row = db
      .prepare(`SELECT value_json FROM app_data WHERE key = ?`)
      .get(String(key));
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json);
    } catch {
      return fallback;
    }
  }

  function setAppData(key, value) {
    const json = JSON.stringify(value);
    db.prepare(
      `INSERT INTO app_data (key, value_json, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = datetime('now')`
    ).run(String(key), json);
    return getAppData(key);
  }

  function backupDatabase(backupsDir = null, { keepDays = 7, force = false } = {}) {
    if (dbPath === ':memory:') {
      return { created: false, skipped: true, reason: 'In-memory database' };
    }

    const targetDir = backupsDir || path.join(path.dirname(dbPath), 'backups');
    fs.mkdirSync(targetDir, { recursive: true });

    const today = new Date().toISOString().slice(0, 10);
    const backupPath = path.join(targetDir, `jobs-${today}.db`);
    if (fs.existsSync(backupPath) && !force) {
      return { created: false, skipped: true, reason: 'Daily backup already exists', backupPath };
    }

    if (fs.existsSync(backupPath) && force) {
      fs.unlinkSync(backupPath);
    }

    const escapedPath = backupPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedPath}';`);

    // Prune oldest daily snapshots beyond keepDays
    const files = fs
      .readdirSync(targetDir)
      .filter((name) => /^jobs-\d{4}-\d{2}-\d{2}\.db$/.test(name))
      .sort()
      .reverse();
    for (const oldFile of files.slice(Math.max(1, keepDays))) {
      fs.rmSync(path.join(targetDir, oldFile), { force: true });
    }

    return { created: true, skipped: false, backupPath, totalBackups: Math.min(files.length, keepDays) };
  }

  function createNotification({ type, title, message, jobId = null }) {
    const res = db
      .prepare(
        `INSERT INTO notifications (type, title, message, job_id)
         VALUES (?, ?, ?, ?)`
      )
      .run(type, title, message, jobId);

    return db
      .prepare(`SELECT * FROM notifications WHERE id = ?`)
      .get(Number(res.lastInsertRowid));
  }

  function listNotifications({ unreadOnly = false, limit = 30 } = {}) {
    const where = unreadOnly ? 'WHERE is_read = 0' : '';
    const items = db
      .prepare(
        `SELECT * FROM notifications ${where} ORDER BY id DESC LIMIT ?`
      )
      .all(limit);
    const unreadRow = db
      .prepare(`SELECT COUNT(*) AS count FROM notifications WHERE is_read = 0`)
      .get();
    return { items, unreadCount: Number(unreadRow.count) };
  }

  function markNotificationRead(id) {
    db.prepare(`UPDATE notifications SET is_read = 1 WHERE id = ?`).run(id);
    return db.prepare(`SELECT * FROM notifications WHERE id = ?`).get(id) || null;
  }

  function markAllNotificationsRead() {
    db.prepare(`UPDATE notifications SET is_read = 1 WHERE is_read = 0`).run();
    return listNotifications();
  }

  function setJobResume(id, { resumePath, tailorSummary, coverLetter = null, description = null }) {
    const existing = getJobStmt.get(id);
    if (!existing) {
      const err = new Error(`Job ${id} not found`);
      err.code = 'NOT_FOUND';
      throw err;
    }

    const nextDescription =
      description && (!existing.description || existing.description.length < 40)
        ? description
        : existing.description;
    const nextCoverLetter =
      coverLetter !== null && coverLetter !== undefined && String(coverLetter).trim() !== ''
        ? String(coverLetter).trim()
        : existing.cover_letter;

    db.prepare(
      `UPDATE jobs
       SET resume_path = ?,
           tailor_summary = ?,
           cover_letter = ?,
           description = ?,
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(resumePath, tailorSummary, nextCoverLetter, nextDescription, id);

    insertEventStmt.run(id, existing.status, existing.status, `Resume tailored: ${tailorSummary}`);
    return getJobById(id);
  }

  function countSubmittedToday() {
    const row = db
      .prepare(
        `SELECT COUNT(DISTINCT job_id) AS count
         FROM job_events
         WHERE to_status = ? AND date(created_at) = date('now')`
      )
      .get(JOB_STATUS.SUBMITTED);
    return Number(row?.count || 0);
  }

  function listUntailoredPendingJobs(limit = 20) {
    return db
      .prepare(
        `SELECT * FROM jobs
         WHERE status IN (?, ?) AND (resume_path IS NULL OR resume_path = '')
         ORDER BY CASE status WHEN ? THEN 0 ELSE 1 END, COALESCE(match_score, 0) DESC, id DESC
         LIMIT ?`
      )
      .all(JOB_STATUS.DISCOVERED, JOB_STATUS.AWAITING_APPROVAL, JOB_STATUS.DISCOVERED, limit);
  }

  function listRunnableJobs(limit = 10, { includeReadyToSubmit = false } = {}) {
    if (includeReadyToSubmit) {
      return db
        .prepare(
          `SELECT * FROM jobs
           WHERE status IN (?, ?, ?)
           ORDER BY CASE status
             WHEN ? THEN 0
             WHEN ? THEN 1
             ELSE 2
           END, updated_at ASC, id ASC
           LIMIT ?`
        )
        .all(
          JOB_STATUS.READY_TO_SUBMIT,
          JOB_STATUS.READY_TO_RESUME,
          JOB_STATUS.APPROVED,
          JOB_STATUS.READY_TO_SUBMIT,
          JOB_STATUS.READY_TO_RESUME,
          limit
        );
    }

    return db
      .prepare(
        `SELECT * FROM jobs
         WHERE status IN (?, ?)
         ORDER BY CASE status WHEN ? THEN 0 ELSE 1 END, updated_at ASC, id ASC
         LIMIT ?`
      )
      .all(
        JOB_STATUS.READY_TO_RESUME,
        JOB_STATUS.APPROVED,
        JOB_STATUS.READY_TO_RESUME,
        limit
      );
  }

  function findQaAnswer(questionText = '') {
    const normalized = String(questionText).toLowerCase().trim();
    if (!normalized) return null;
    const items = listQa()
      .map((item) => ({
        ...item,
        _pattern: String(item.question_pattern || '').toLowerCase().trim(),
      }))
      .filter((item) => item._pattern.length > 0)
      .sort((a, b) => b._pattern.length - a._pattern.length);

    for (const item of items) {
      if (normalized.includes(item._pattern) || item._pattern.includes(normalized)) {
        return item.answer;
      }
    }
    return null;
  }

  return {
    db,
    insertJob,
    getJobById,
    listJobs,
    getStats,
    transitionJob,
    setJobResume,
    listUntailoredPendingJobs,
    listRunnableJobs,
    upsertQa,
    listQa,
    deleteQa,
    findQaAnswer,
    countSubmittedToday,
    getAppData,
    setAppData,
    backupDatabase,
    createNotification,
    listNotifications,
    markNotificationRead,
    markAllNotificationsRead,
    close: () => db.close(),
  };
}
