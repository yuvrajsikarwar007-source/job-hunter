import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDatabase, JOB_STATUS } from '../src/db.js';
import { collectJobs, evaluateJob } from '../src/collector.js';
import { createApp } from '../src/app.js';
import { createTelegramClient } from '../src/telegram.js';

function startTestServer(dbApi, options = {}) {
  const app = createApp(dbApi, options);
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('evaluateJob filters excluded keywords and scores matches', () => {
  const filters = {
    includeKeywords: ['node', 'backend'],
    excludeKeywords: ['director'],
    locations: ['remote'],
  };

  const good = evaluateJob(
    {
      title: 'Backend Node Engineer',
      location: 'Remote',
      description: 'Build backend APIs with Node.js',
    },
    filters
  );
  assert.equal(good.accepted, true);
  assert.ok(good.score >= 70);

  const excluded = evaluateJob(
    {
      title: 'Director of Backend Engineering',
      location: 'Remote',
      description: 'Node backend leadership',
    },
    filters
  );
  assert.equal(excluded.accepted, false);
});

test('collectJobs inserts matching jobs and deduplicates by URL', async () => {
  const dbApi = createDatabase(':memory:');
  const fakeConfig = {
    filters: {
      includeKeywords: ['node'],
      excludeKeywords: [],
      locations: ['remote'],
    },
    sources: [
      {
        name: 'Mock Remotive',
        type: 'remotive',
        url: 'https://example.test/jobs',
        enabled: true,
      },
    ],
  };

  const fakeFetch = async () => ({
    ok: true,
    json: async () => ({
      jobs: [
        {
          url: 'https://example.test/job/1',
          company_name: 'Acme',
          title: 'Node.js Developer',
          candidate_required_location: 'Remote',
          description: '<p>Node Express APIs</p>',
        },
        {
          url: 'https://example.test/job/2',
          company_name: 'Beta',
          title: 'Accountant',
          candidate_required_location: 'Remote',
          description: '<p>Tax prep</p>',
        },
      ],
    }),
  });

  try {
    const first = await collectJobs(dbApi, { config: fakeConfig, fetchImpl: fakeFetch });
    assert.equal(first.fetched, 2);
    assert.equal(first.matched, 1);
    assert.equal(first.inserted, 1);

    const second = await collectJobs(dbApi, { config: fakeConfig, fetchImpl: fakeFetch });
    assert.equal(second.inserted, 0);
    assert.equal(second.duplicates, 1);
  } finally {
    dbApi.close();
  }
});

test('Express API supports approve, pause, resume with QA memory, and submit flow', async () => {
  const dbApi = createDatabase(':memory:');
  const server = await startTestServer(dbApi);

  try {
    // 1. Add manual job
    const createRes = await fetch(`${server.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://jobs.example/123',
        company: 'Acme Corp',
        title: 'Backend Engineer',
        location: 'Remote',
        matchScore: 88,
      }),
    });
    assert.equal(createRes.status, 201);
    const { job: created } = await createRes.json();
    assert.equal(created.status, JOB_STATUS.AWAITING_APPROVAL);

    // 2. Approve
    const approveRes = await fetch(`${server.baseUrl}/api/jobs/${created.id}/approve`, {
      method: 'POST',
    });
    assert.equal(approveRes.status, 200);
    const { job: approved } = await approveRes.json();
    assert.equal(approved.status, JOB_STATUS.APPROVED);

    // 3. Pause on issue (does not cancel!)
    const pauseRes = await fetch(`${server.baseUrl}/api/jobs/${created.id}/pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueNote: 'Unknown question: Notice period?' }),
    });
    assert.equal(pauseRes.status, 200);
    const { job: paused } = await pauseRes.json();
    assert.equal(paused.status, JOB_STATUS.PAUSED_ON_ISSUE);

    // 4. Cannot mark submitted directly while paused
    const badSubmit = await fetch(`${server.baseUrl}/api/jobs/${created.id}/submitted`, {
      method: 'POST',
    });
    assert.equal(badSubmit.status, 409);

    // 5. Resolve & Resume + save to QA memory
    const resumeRes = await fetch(`${server.baseUrl}/api/jobs/${created.id}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userResolution: '30 days',
        saveToQa: true,
        questionPattern: 'Notice period',
      }),
    });
    assert.equal(resumeRes.status, 200);
    const { job: resumed, savedQa } = await resumeRes.json();
    assert.equal(resumed.status, JOB_STATUS.READY_TO_RESUME);
    assert.equal(savedQa.answer, '30 days');

    // 6. Submit
    const submitRes = await fetch(`${server.baseUrl}/api/jobs/${created.id}/submitted`, {
      method: 'POST',
    });
    assert.equal(submitRes.status, 200);
    const { job: submitted } = await submitRes.json();
    assert.equal(submitted.status, JOB_STATUS.SUBMITTED);

    // 7. Verify QA memory, notifications & stats
    const notifRes = await fetch(`${server.baseUrl}/api/notifications`);
    const notifData = await notifRes.json();
    assert.equal(notifData.unreadCount, 1);
    assert.equal(notifData.items[0].type, 'PAUSED_ON_ISSUE');

    const readAllRes = await fetch(`${server.baseUrl}/api/notifications/read-all`, {
      method: 'POST',
    });
    const readAllData = await readAllRes.json();
    assert.equal(readAllData.unreadCount, 0);

    const qaRes = await fetch(`${server.baseUrl}/api/qa`);
    const { items } = await qaRes.json();
    assert.equal(items.length, 1);
    assert.equal(items[0].answer, '30 days');

    const healthRes = await fetch(`${server.baseUrl}/api/health`);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.stats.byStatus.SUBMITTED, 1);
  } finally {
    await server.close();
    dbApi.close();
  }
});

test('Week 2: tailor endpoint generates valid PDF, serves it, and Telegram Approve callback transitions job', async () => {
  const dbApi = createDatabase(':memory:');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-apply-resumes-'));
  const telegramCalls = [];

  const mockTelegramFetch = async (url, init) => {
    telegramCalls.push({ url, init });
    return {
      ok: true,
      json: async () => ({ ok: true, result: { message_id: 99 } }),
    };
  };

  const telegram = createTelegramClient({
    token: 'test-bot-token',
    chatId: '12345',
    fetchImpl: mockTelegramFetch,
  });

  const server = await startTestServer(dbApi, {
    telegram,
    tailorOptions: { resumesDir: tempDir, useLlm: false },
  });

  try {
    const createRes = await fetch(`${server.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://jobs.example/node-eng',
        company: 'Acme Cloud',
        title: 'Backend Node.js Engineer',
        location: 'Remote',
        description: 'Build Node.js, Express, PostgreSQL, and TypeScript REST APIs.',
        matchScore: 95,
      }),
    });
    assert.equal(createRes.status, 201);
    const { job } = await createRes.json();

    // Generate tailored PDF + send to mocked Telegram
    const tailorRes = await fetch(`${server.baseUrl}/api/jobs/${job.id}/tailor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendToTelegram: true }),
    });
    assert.equal(tailorRes.status, 200);
    const tailored = await tailorRes.json();
    assert.ok(tailored.resumePath.endsWith(`resume_${job.id}.pdf`));
    assert.equal(fs.existsSync(tailored.resumePath), true);
    assert.equal(fs.readFileSync(tailored.resumePath).subarray(0, 5).toString(), '%PDF-');
    assert.equal(tailored.telegram.sent, true);
    assert.equal(tailored.telegram.withPdf, true);
    assert.ok(telegramCalls.some((c) => c.url.endsWith('/sendDocument')));

    // Serve generated PDF via Express
    const pdfRes = await fetch(`${server.baseUrl}/api/jobs/${job.id}/resume`);
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');

    // Simulate user tapping "✅ Approve" in Telegram
    const cbResult = await telegram.handleCallbackQuery(dbApi, {
      id: 'cb-1',
      data: `approve:${job.id}`,
      message: { message_id: 99, chat: { id: 12345 } },
    });
    assert.equal(cbResult.handled, true);
    assert.equal(cbResult.nextStatus, JOB_STATUS.APPROVED);
    assert.equal(dbApi.getJobById(job.id).status, JOB_STATUS.APPROVED);
  } finally {
    await server.close();
    dbApi.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
