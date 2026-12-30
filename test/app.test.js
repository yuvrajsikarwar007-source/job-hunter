import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDatabase, JOB_STATUS } from '../src/db.js';
import { collectJobs, evaluateJob, normalizeJobUrl } from '../src/collector.js';
import { createPipelineRunner } from '../src/pipeline.js';
import { createApp } from '../src/app.js';
import { createTelegramClient } from '../src/telegram.js';
import {
  getConfiguredLlmProviders,
  refineWithLlmFallback,
  stripPiiForLlm,
  tailorJob,
  fetchMissingJobDescription,
  isSafeBulletRewrite,
  renderResumePdf,
} from '../src/tailor.js';
import { applyToJob, runApprovedQueue, verifySubmission, resolveFieldValue, resolveChromePath } from '../src/applier.js';
import http from 'node:http';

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

test('Week 3: resolveFieldValue matches profile fields and qa_memory', () => {
  const dbApi = createDatabase(':memory:');
  try {
    dbApi.upsertQa('Notice period', '30 days');
    const profile = {
      firstName: 'Yuvraj',
      lastName: 'Sikarwar',
      email: 'yuvraj@example.com',
      linkedin: 'https://linkedin.com/in/yuvraj',
    };

    assert.equal(resolveFieldValue({ label: 'First Name *' }, profile, dbApi), 'Yuvraj');
    assert.equal(resolveFieldValue({ label: 'Email Address' }, profile, dbApi), 'yuvraj@example.com');
    assert.equal(resolveFieldValue({ label: 'LinkedIn Profile' }, profile, dbApi), 'https://linkedin.com/in/yuvraj');
    assert.equal(resolveFieldValue({ label: 'What is your notice period?' }, profile, dbApi), '30 days');
    assert.equal(resolveFieldValue({ label: 'Favorite color?' }, profile, dbApi), null);
  } finally {
    dbApi.close();
  }
});

test('Week 3: apply endpoint pauses on unknown required question, learns answer, and completes dry-run', async () => {
  const dbApi = createDatabase(':memory:');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'job-apply-w3-'));
  const resumesDir = path.join(tempRoot, 'resumes');
  const screenshotsDir = path.join(tempRoot, 'screenshots');

  const fakeActions = [];
  const fakeLauncher = async () => ({
    page: {
      goto: async () => {},
      locator: (selector) => ({
        fill: async (val) => fakeActions.push({ type: 'fill', selector, val }),
        selectOption: async (val) => fakeActions.push({ type: 'select', selector, val }),
        first: () => ({
          count: async () => (selector.includes('file') ? 1 : 0),
          setInputFiles: async (filePath) => fakeActions.push({ type: 'upload', filePath }),
          click: async () => fakeActions.push({ type: 'click', selector }),
        }),
      }),
      evaluate: async (fn) => {
        const src = fn.toString();
        if (src.includes('input[type="password"]')) return null;
        return [
          {
            selector: '[data-jh-field="job-hunter-field-0"]',
            tag: 'input',
            type: 'text',
            name: 'first_name',
            placeholder: '',
            label: 'First Name *',
            currentValue: '',
            required: true,
          },
          {
            selector: '[data-jh-field="job-hunter-field-1"]',
            tag: 'input',
            type: 'text',
            name: 'custom_q',
            placeholder: '',
            label: 'How did you hear about us? *',
            currentValue: '',
            required: true,
          },
        ];
      },
      screenshot: async ({ path: out }) => {
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, 'PNG_PLACEHOLDER');
      },
    },
    close: async () => {},
  });

  const server = await startTestServer(dbApi, {
    tailorOptions: { resumesDir, useLlm: false },
    applierOptions: {
      screenshotsDir,
      browserLauncher: fakeLauncher,
      profile: { firstName: 'Yuvraj', email: 'yuvraj@example.com' },
    },
  });

  try {
    const createRes = await fetch(`${server.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://boards.greenhouse.io/example/jobs/1',
        company: 'Example',
        title: 'Backend Node Engineer',
        location: 'Remote',
      }),
    });
    const { job } = await createRes.json();

    await fetch(`${server.baseUrl}/api/jobs/${job.id}/tailor`, { method: 'POST' });
    await fetch(`${server.baseUrl}/api/jobs/${job.id}/approve`, { method: 'POST' });

    // 1. First run hits unknown required question -> PAUSED_ON_ISSUE
    const pauseRun = await fetch(`${server.baseUrl}/api/jobs/${job.id}/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(pauseRun.status, 200);
    const pausePayload = await pauseRun.json();
    assert.equal(pausePayload.result.status, JOB_STATUS.PAUSED_ON_ISSUE);
    assert.match(pausePayload.result.issueNote, /Unknown required question: How did you hear about us\?/);

    // 2. User resolves & saves to QA memory -> READY_TO_RESUME
    const resumeRes = await fetch(`${server.baseUrl}/api/jobs/${job.id}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userResolution: 'GitHub',
        saveToQa: true,
        questionPattern: 'How did you hear about us?',
      }),
    });
    assert.equal(resumeRes.status, 200);

    // 3. Re-run in dry-run -> fills both fields, uploads PDF, stops before Submit
    const dryRun = await fetch(`${server.baseUrl}/api/jobs/${job.id}/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(dryRun.status, 200);
    const dryPayload = await dryRun.json();
    assert.equal(dryPayload.result.status, JOB_STATUS.READY_TO_SUBMIT);
    assert.match(dryPayload.result.issueNote, /Dry-run filled 2 field\(s\) \+ uploaded tailored PDF/);
    assert.equal(dbApi.listRunnableJobs(5, { includeReadyToSubmit: false }).length, 0);
    assert.equal(dbApi.listRunnableJobs(5, { includeReadyToSubmit: true }).length, 1);
    assert.ok(fakeActions.some((a) => a.type === 'upload'));
    assert.ok(fakeActions.some((a) => a.val === 'GitHub'));

    // Verify screenshot is served by Express
    const shotName = path.basename(dryPayload.result.screenshotPath);
    const shotRes = await fetch(`${server.baseUrl}/screenshots/${shotName}`);
    assert.equal(shotRes.status, 200);
  } finally {
    await server.close();
    dbApi.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Week 3: real Playwright Chrome fills local HTML form, uploads PDF, and captures screenshot', async (t) => {
  if (!resolveChromePath()) {
    t.skip('No local Chrome binary available');
    return;
  }

  const dbApi = createDatabase(':memory:');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'job-apply-real-'));
  const resumesDir = path.join(tempRoot, 'resumes');
  const screenshotsDir = path.join(tempRoot, 'screenshots');
  const userDataDir = path.join(tempRoot, 'browser-profile');

  const formServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`
      <html><body>
        <h1>Apply: Backend Engineer</h1>
        <form id="application_form">
          <label for="fname">First Name *</label>
          <input id="fname" name="first_name" required />
          <label for="email">Email *</label>
          <input id="email" name="email" type="email" required />
          <label for="resume">Resume</label>
          <input id="resume" name="resume" type="file" />
          <button type="submit">Submit Application</button>
        </form>
      </body></html>
    `);
  });

  await new Promise((resolve) => formServer.listen(0, '127.0.0.1', resolve));
  const formPort = formServer.address().port;

  const server = await startTestServer(dbApi, {
    tailorOptions: { resumesDir, useLlm: false },
    applierOptions: {
      screenshotsDir,
      userDataDir,
      headless: true,
      profile: { firstName: 'Yuvraj', email: 'yuvraj@example.com' },
    },
  });

  try {
    const createRes = await fetch(`${server.baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `http://127.0.0.1:${formPort}/apply`,
        company: 'Local ATS',
        title: 'Backend Engineer',
      }),
    });
    const { job } = await createRes.json();

    await fetch(`${server.baseUrl}/api/jobs/${job.id}/tailor`, { method: 'POST' });
    await fetch(`${server.baseUrl}/api/jobs/${job.id}/approve`, { method: 'POST' });

    const applyRes = await fetch(`${server.baseUrl}/api/jobs/${job.id}/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(applyRes.status, 200);
    const { result } = await applyRes.json();
    assert.equal(result.status, JOB_STATUS.READY_TO_SUBMIT);
    assert.match(result.issueNote, /Dry-run filled 2 field\(s\) \+ uploaded tailored PDF/);
    assert.equal(fs.existsSync(result.screenshotPath), true);
    assert.ok(fs.statSync(result.screenshotPath).size > 1000);
  } finally {
    await new Promise((resolve) => formServer.close(resolve));
    await server.close();
    dbApi.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('LLM tailoring strips PII and uses lightweight Google Gemini -> Groq fallback', async () => {
  const redacted = stripPiiForLlm(
    'Contact Jane Doe at jane@example.com or +1 (555) 123-4567 or https://github.com/janedoe in Bengaluru',
    {
      name: 'Jane Doe',
      email: 'jane@example.com',
      phone: '+1 (555) 123-4567',
      location: 'Bengaluru',
      links: ['github.com/janedoe'],
    }
  );
  assert.ok(!redacted.includes('Jane Doe'));
  assert.ok(!redacted.includes('jane@example.com'));
  assert.ok(!redacted.includes('555'));
  assert.ok(!redacted.includes('github.com/janedoe'));
  assert.ok(!redacted.includes('Bengaluru'));

  const providers = getConfiguredLlmProviders({
    GEMINI_API_KEY: 'gem-key',
    GROQ_API_KEY: 'groq-key',
  });
  assert.deepEqual(
    providers.map((p) => ({ name: p.name, model: p.model })),
    [
      { name: 'gemini', model: 'gemini-3.1-flash-lite' },
      { name: 'groq', model: 'openai/gpt-oss-20b' },
    ]
  );

  const reordered = getConfiguredLlmProviders({
    LLM_PROVIDER_ORDER: 'groq,gemini',
    GEMINI_API_KEY: 'gem-key',
    GROQ_API_KEY: 'groq-key',
  });
  assert.deepEqual(reordered.map((p) => p.name), ['groq', 'gemini']);

  const baseTailored = {
    name: 'Jane Doe',
    email: 'jane@example.com',
    phone: '+1 (555) 123-4567',
    location: 'Bengaluru',
    links: ['github.com/janedoe'],
    summary: 'Backend engineer Jane Doe (jane@example.com) building APIs.',
    skills: ['Node.js', 'SQLite'],
    tailorSummary: 'Deterministic summary',
  };
  const job = { title: 'Backend Engineer', company: 'Acme', description: 'Node.js APIs' };

  // 1. Gemini 429 -> falls back to Groq (and strips markdown JSON fences + PII)
  const calls = [];
  const fallbackResult = await refineWithLlmFallback(baseTailored, job, {
    providers,
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      if (url.includes('generativelanguage.googleapis.com')) {
        return { ok: false, status: 429, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content:
                  '```json\n{"summary":"Node.js engineer focused on APIs.","tailorSummary":"Aligned via Groq."}\n```',
              },
            },
          ],
        }),
      };
    },
  });

  assert.equal(fallbackResult.llmProvider, 'groq');
  assert.equal(fallbackResult.tailored.summary, 'Node.js engineer focused on APIs.');
  assert.equal(fallbackResult.tailored.tailorSummary, 'Aligned via Groq.');
  assert.equal(calls.length, 2);
  assert.ok(!calls[0].body.messages[0].content.includes('jane@example.com'));
  assert.ok(!calls[0].body.messages[0].content.includes('Jane Doe'));

  // 2. Both providers fail -> falls back cleanly to deterministic summary
  const failResult = await refineWithLlmFallback(baseTailored, job, {
    providers,
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  });
  assert.equal(failResult.llmProvider, null);
  assert.equal(failResult.tailored.summary, baseTailored.summary);
  assert.equal(failResult.tailored.tailorSummary, baseTailored.tailorSummary);
});

test('collector uses word-boundary matching and normalizes tracking params in URLs', () => {
  const filters = {
    includeKeywords: ['react', 'node'],
    excludeKeywords: ['vp'],
    locations: ['remote'],
  };

  // "vp" must NOT exclude "MVP", and "react" must NOT match "Reactive"
  const mvpNode = evaluateJob(
    { title: 'MVP Node Engineer', location: 'Remote', description: 'Build Node APIs' },
    filters
  );
  assert.equal(mvpNode.accepted, true);

  const reactive = evaluateJob(
    { title: 'Reactive Systems Architect', location: 'Remote', description: 'Scala and Akka' },
    filters
  );
  assert.equal(reactive.accepted, false);

  // "c" must NOT match inside "C++" or "C#"
  const cppOnly = evaluateJob(
    { title: 'C++ Engineer', location: 'Remote', description: 'Modern C++ and STL' },
    { includeKeywords: ['engineer'], excludeKeywords: [], locations: ['remote'] },
    { resumeSkills: ['C', 'C++'] }
  );
  assert.deepEqual(cppOnly.matchedSkills, ['c++']);

  const a = normalizeJobUrl('https://boards.greenhouse.io/acme/jobs/123?gh_jid=123&utm_source=linkedin&gh_src=abc#app');
  const b = normalizeJobUrl('https://boards.greenhouse.io/acme/jobs/123?gh_jid=123&ref=twitter');
  assert.equal(a, 'https://boards.greenhouse.io/acme/jobs/123?gh_jid=123');
  assert.equal(a, b);
});

test('pipeline runner chains collect -> tailor, guards overlaps, and respects AUTO_APPLY=false', async () => {
  const dbApi = createDatabase(':memory:');
  const calls = [];
  let releaseCollect;

  const seeded = dbApi.insertJob({
    url: 'https://jobs.example/pipeline-test',
    source: 'Manual',
    company: 'Acme',
    title: 'Engineer',
  });

  const pipeline = createPipelineRunner(dbApi, {
    collectFn: async () => {
      calls.push('collect');
      await new Promise((resolve) => {
        releaseCollect = resolve;
      });
      return { fetched: 1, matched: 1, inserted: 1, duplicates: 0, errors: [] };
    },
    tailorFn: async () => {
      calls.push('tailor');
      return { processed: 1, tailored: 1, jobs: [{ id: seeded.id, title: 'Engineer' }] };
    },
    applyFn: async () => {
      calls.push('apply');
      return { processed: 0, results: [] };
    },
  });

  try {
    const first = pipeline.run({ env: { AUTO_COLLECT: 'true', AUTO_TAILOR: 'true', AUTO_APPLY: 'false' } });
    // Wait a tick for collectFn to start
    await Promise.resolve();
    assert.equal(pipeline.isRunning(), true);

    const overlap = await pipeline.run({ env: { AUTO_COLLECT: 'true' } });
    assert.equal(overlap.skipped, true);

    releaseCollect();
    const summary = await first;
    assert.equal(pipeline.isRunning(), false);
    assert.deepEqual(calls, ['collect', 'tailor']);
    assert.equal(summary.tailor.tailored, 1);
    assert.equal(summary.apply, null);
  } finally {
    dbApi.close();
  }
});

test('applyToJob lists all unknown required questions and pauses on unconfirmed submit', async () => {
  const dbApi = createDatabase(':memory:');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'job-apply-checks-'));

  const makeLauncher = (fields, submitConfirmed) => async () => ({
    page: {
      url: () => 'https://boards.greenhouse.io/acme/jobs/1',
      goto: async () => {},
      waitForLoadState: async () => {},
      locator: (selector) => ({
        fill: async () => {},
        selectOption: async () => {},
        first: () => ({
          count: async () => (selector.includes('submit') ? 1 : 0),
          click: async () => {},
        }),
      }),
      evaluate: async (fn) => {
        const src = fn.toString();
        if (src.includes('input[type="password"]')) return null;
        if (src.includes('thank you')) {
          return {
            hasConfirmation: Boolean(submitConfirmed),
            confirmationMatch: submitConfirmed ? 'Thank you for applying' : '',
            errors: [],
          };
        }
        return fields;
      },
      screenshot: async ({ path: out }) => {
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, 'PNG');
      },
    },
    close: async () => {},
  });

  try {
    const j1 = dbApi.insertJob({
      url: 'https://boards.greenhouse.io/acme/jobs/1',
      source: 'Manual',
      company: 'Acme',
      title: 'Engineer',
      status: JOB_STATUS.APPROVED,
    });

    const multiMissing = await applyToJob(dbApi, j1.id, {
      dryRun: true,
      screenshotsDir: tempRoot,
      profile: {},
      browserLauncher: makeLauncher(
        [
          { selector: '#q1', tag: 'input', type: 'text', name: 'q1', label: 'Favorite language *', currentValue: '', required: true },
          { selector: '#q2', tag: 'input', type: 'text', name: 'q2', label: 'Start date *', currentValue: '', required: true },
        ],
        false
      ),
    });
    assert.equal(multiMissing.status, JOB_STATUS.PAUSED_ON_ISSUE);
    assert.match(multiMissing.issueNote, /Unknown required questions \(2\): Favorite language; Start date/);

    const j2 = dbApi.insertJob({
      url: 'https://boards.greenhouse.io/acme/jobs/2',
      source: 'Manual',
      company: 'Acme',
      title: 'Engineer 2',
      status: JOB_STATUS.APPROVED,
    });

    const unconfirmed = await applyToJob(dbApi, j2.id, {
      dryRun: false,
      screenshotsDir: tempRoot,
      verifyOptions: { maxAttempts: 1, pollMs: 0 },
      profile: { firstName: 'Jane' },
      browserLauncher: makeLauncher(
        [
          { selector: '#f1', tag: 'input', type: 'text', name: 'first_name', label: 'First Name *', currentValue: '', required: true },
        ],
        false
      ),
    });
    assert.equal(unconfirmed.status, JOB_STATUS.PAUSED_ON_ISSUE);
    assert.match(unconfirmed.issueNote, /no confirmation message or URL change/);
  } finally {
    dbApi.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('verifySubmission rejects validation errors and hash-only URL changes, accepts real confirmation', async () => {
  // 1. Validation error blocks submission even if confirmation text exists on page
  const errResult = await verifySubmission(
    {
      url: () => 'https://boards.greenhouse.io/acme/jobs/1/confirmation',
      evaluate: async () => ({
        hasConfirmation: true,
        confirmationMatch: 'Thank you',
        errors: ['email: Please enter a valid email address'],
      }),
    },
    'https://boards.greenhouse.io/acme/jobs/1',
    { maxAttempts: 1, pollMs: 0 }
  );
  assert.equal(errResult.verified, false);
  assert.match(errResult.reason, /validation\/field error/);

  // 2. Hash-only change (#app -> #error) must NOT count as redirect
  const hashResult = await verifySubmission(
    {
      url: () => 'https://boards.greenhouse.io/acme/jobs/1#error',
      evaluate: async () => ({ hasConfirmation: false, confirmationMatch: '', errors: [] }),
    },
    'https://boards.greenhouse.io/acme/jobs/1#app',
    { maxAttempts: 1, pollMs: 0 }
  );
  assert.equal(hashResult.verified, false);

  // 3. Real confirmation text passes
  const textResult = await verifySubmission(
    {
      url: () => 'https://boards.greenhouse.io/acme/jobs/1',
      evaluate: async () => ({
        hasConfirmation: true,
        confirmationMatch: 'Application received',
        errors: [],
      }),
    },
    'https://boards.greenhouse.io/acme/jobs/1',
    { maxAttempts: 1, pollMs: 0 }
  );
  assert.equal(textResult.verified, true);
  assert.match(textResult.reason, /Application received/);

  // 4. Real URL redirect passes when no errors exist
  const redirectResult = await verifySubmission(
    {
      url: () => 'https://boards.greenhouse.io/acme/jobs/1/confirmation',
      evaluate: async () => ({ hasConfirmation: false, confirmationMatch: '', errors: [] }),
    },
    'https://boards.greenhouse.io/acme/jobs/1',
    { maxAttempts: 1, pollMs: 0 }
  );
  assert.equal(redirectResult.verified, true);
  assert.match(redirectResult.reason, /URL change/);
});

test('db upgrade: DISCOVERED -> AWAITING_APPROVAL on tailor, longest-match QA + delete, DB profile/resume & daily backup', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'job-db-upgrade-'));
  const dbPath = path.join(tempRoot, 'jobs.db');
  const backupsDir = path.join(tempRoot, 'backups');
  const resumesDir = path.join(tempRoot, 'resumes');
  const dbApi = createDatabase(dbPath);
  const server = await startTestServer(dbApi, {
    tailorOptions: { resumesDir, useLlm: false },
  });

  try {
    // 1. Collect inserts as DISCOVERED, tailor transitions DISCOVERED -> AWAITING_APPROVAL
    const fakeConfig = {
      filters: { includeKeywords: ['python'], excludeKeywords: [], locations: ['remote'] },
      sources: [{ name: 'Mock', type: 'remotive', url: 'https://example.test', enabled: true }],
    };
    const fakeFetch = async () => ({
      ok: true,
      json: async () => ({
        jobs: [
          {
            url: 'https://example.test/py-1',
            company_name: 'Acme',
            title: 'Python Engineer',
            candidate_required_location: 'Remote',
            description: 'Build Python APIs',
          },
        ],
      }),
    });
    const collected = await collectJobs(dbApi, { config: fakeConfig, fetchImpl: fakeFetch });
    assert.equal(collected.inserted, 1);
    const jobId = collected.newJobs[0].id;
    assert.equal(dbApi.getJobById(jobId).status, JOB_STATUS.DISCOVERED);

    const savedResume = {
      name: 'Test Candidate',
      summary: 'Python developer',
      skills: ['Python'],
      experience: [],
      projects: [],
      education: [],
    };
    const resumePut = await fetch(`${server.baseUrl}/api/settings/resume`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resume: savedResume }),
    });
    assert.equal(resumePut.status, 200);

    const profilePut = await fetch(`${server.baseUrl}/api/settings/profile`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile: { firstName: 'Test', email: 'test@example.com' } }),
    });
    assert.equal(profilePut.status, 200);
    const profileGet = await (await fetch(`${server.baseUrl}/api/settings/profile`)).json();
    assert.equal(profileGet.source, 'database');
    assert.equal(profileGet.profile.firstName, 'Test');

    const tailored = await tailorJob(dbApi, jobId, { resumesDir, useLlm: false });
    assert.equal(tailored.job.status, JOB_STATUS.AWAITING_APPROVAL);

    // 2. QA memory longest-match wins + DELETE /api/qa/:id
    const q1 = dbApi.upsertQa('authorized', 'Generic Yes');
    const q2 = dbApi.upsertQa('authorized to work in India', 'Yes, citizen');
    assert.equal(dbApi.findQaAnswer('Are you authorized to work in India?'), 'Yes, citizen');
    const delRes = await fetch(`${server.baseUrl}/api/qa/${q2.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(dbApi.findQaAnswer('Are you authorized to work in India?'), 'Generic Yes');
    assert.ok(q1.id);

    // 3. Atomic daily backup creates file and skips duplicate run unless forced
    const firstBackup = dbApi.backupDatabase(backupsDir);
    assert.equal(firstBackup.created, true);
    assert.equal(fs.existsSync(firstBackup.backupPath), true);

    const secondBackup = dbApi.backupDatabase(backupsDir);
    assert.equal(secondBackup.created, false);
    assert.equal(secondBackup.skipped, true);

    const forcedBackup = dbApi.backupDatabase(backupsDir, { force: true });
    assert.equal(forcedBackup.created, true);
  } finally {
    await server.close();
    dbApi.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('form filling: radio, checkbox, combobox, cover letter matching, and daily rate limit', async () => {
  const dbApi = createDatabase(':memory:');
  try {
    assert.equal(
      resolveFieldValue(
        { label: 'Why do you want to join Acme?' },
        {},
        dbApi,
        { cover_letter: 'My Python and FastAPI projects align closely with Acme.' }
      ),
      'My Python and FastAPI projects align closely with Acme.'
    );

    // Fill daily limit with 1 submitted job today -> live runApprovedQueue skips cleanly
    const j1 = dbApi.insertJob({
      url: 'https://jobs.example/done-today',
      source: 'Manual',
      company: 'Acme',
      title: 'Role 1',
      status: JOB_STATUS.APPROVED,
    });
    dbApi.transitionJob(j1.id, JOB_STATUS.SUBMITTED, { note: 'Submitted earlier today' });

    const j2 = dbApi.insertJob({
      url: 'https://jobs.example/waiting',
      source: 'Manual',
      company: 'Beta',
      title: 'Role 2',
      status: JOB_STATUS.APPROVED,
    });

    const capped = await runApprovedQueue(dbApi, { dryRun: false, dailyLimit: 1 });
    assert.equal(capped.processed, 0);
    assert.equal(capped.skippedForDailyLimit, true);
    assert.equal(capped.submittedToday, 1);
    assert.equal(dbApi.getJobById(j2.id).status, JOB_STATUS.APPROVED);

    // Single-job live POST /api/jobs/:id/apply also enforces daily limit (429)
    const capServer = await startTestServer(dbApi, { applierOptions: { dailyLimit: 1 } });
    try {
      const capRes = await fetch(`${capServer.baseUrl}/api/jobs/${j2.id}/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false }),
      });
      assert.equal(capRes.status, 429);
    } finally {
      await capServer.close();
    }
  } finally {
    dbApi.close();
  }

  // Real Playwright test for radio, checkbox, and combobox controls if Chrome exists
  if (!resolveChromePath()) return;
  const db2 = createDatabase(':memory:');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'job-apply-controls-'));
  const formServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`
      <html><body>
        <form id="application_form">
          <fieldset>
            <legend>Work Authorization *</legend>
            <label><input type="radio" name="work_auth" value="Yes" required /> Yes</label>
            <label><input type="radio" name="work_auth" value="No" /> No</label>
          </fieldset>
          <label><input type="checkbox" name="terms" id="terms" required /> I agree to work authorization terms *</label>
          <label for="loc">Location *</label>
          <input id="loc" name="location" role="combobox" aria-autocomplete="list" required />
          <div role="option">Jaipur, Rajasthan</div>
          <button type="submit">Submit</button>
        </form>
      </body></html>
    `);
  });
  await new Promise((resolve) => formServer.listen(0, '127.0.0.1', resolve));
  const formPort = formServer.address().port;

  try {
    const job = db2.insertJob({
      url: `http://127.0.0.1:${formPort}/apply`,
      source: 'Manual',
      company: 'Controls Co',
      title: 'Engineer',
      status: JOB_STATUS.APPROVED,
    });
    db2.upsertQa('terms', 'Yes');
    const result = await applyToJob(db2, job.id, {
      dryRun: true,
      screenshotsDir: tempRoot,
      userDataDir: path.join(tempRoot, 'profile'),
      profile: { workAuthorization: 'Yes', location: 'Jaipur, Rajasthan' },
    });
    assert.equal(result.status, JOB_STATUS.READY_TO_SUBMIT);
    assert.match(result.issueNote, /Dry-run filled 3 field\(s\)/);
  } finally {
    await new Promise((resolve) => formServer.close(resolve));
    db2.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('discovery & tailoring: skill weights, company+title dedup, Ashby/Workable/SmartRecruiters, Lever JD, bullets/coverLetter, 1-page PDF', async () => {
  const dbApi = createDatabase(':memory:');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'job-tailor-adv-'));
  try {
    const filters = { includeKeywords: ['engineer'], excludeKeywords: [], locations: ['remote'] };
    const low = evaluateJob(
      { title: 'Software Engineer', location: 'Remote', description: 'Ruby and Perl' },
      filters,
      { resumeSkills: ['Python', 'FastAPI', 'React'] }
    );
    const high = evaluateJob(
      { title: 'Software Engineer', location: 'Remote', description: 'Python, FastAPI, and React' },
      filters,
      { resumeSkills: ['Python', 'FastAPI', 'React'] }
    );
    assert.ok(high.score > low.score);

    // Cross-source (company, title) deduplication (including legal suffixes like Inc. / Pvt. Ltd.)
    const first = dbApi.insertJob({
      url: 'https://remotive.com/jobs/1',
      source: 'Remotive',
      company: 'Acme Inc.',
      title: 'Backend Engineer',
    });
    const dup = dbApi.insertJob({
      url: 'https://boards.greenhouse.io/acme/jobs/999',
      source: 'Greenhouse',
      company: 'Acme',
      title: 'Backend Engineer!',
    });
    const dupLtd = dbApi.insertJob({
      url: 'https://jobs.lever.co/acme/888',
      source: 'Lever',
      company: 'Acme Pvt. Ltd.',
      title: 'Backend Engineer',
    });
    assert.equal(first.inserted, true);
    assert.equal(dup.inserted, false);
    assert.equal(dup.reason, 'duplicate_company_title');
    assert.equal(dupLtd.inserted, false);
    assert.equal(dupLtd.reason, 'duplicate_company_title');

    // Ashby, Workable, SmartRecruiters collectors
    const multiConfig = {
      filters: { includeKeywords: ['python'], excludeKeywords: [], locations: ['remote'] },
      sources: [
        { name: 'Ashby Test', type: 'ashby', board: 'acme', company: 'AshbyCo', enabled: true },
        { name: 'Workable Test', type: 'workable', account: 'acme', company: 'WorkableCo', enabled: true },
        { name: 'SR Test', type: 'smartrecruiters', companyId: 'acme', enabled: true },
      ],
    };
    const mockFetch = async (url) => {
      if (url.includes('ashbyhq.com')) {
        return {
          ok: true,
          json: async () => ({
            jobs: [{ id: 'a1', title: 'Python Dev', isRemote: true, jobUrl: 'https://jobs.ashbyhq.com/acme/a1', descriptionPlain: 'Python APIs' }],
          }),
        };
      }
      if (url.includes('workable.com')) {
        return {
          ok: true,
          json: async () => ({
            jobs: [{ title: 'Python Backend', telecommuting: true, url: 'https://apply.workable.com/acme/j/1', description: 'Python services' }],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          content: [{ id: 'sr1', name: 'Python Engineer', company: { name: 'SRCo' }, location: { remote: true }, jobAd: { sections: { jobDescription: { text: 'Python stack' } } } }],
        }),
      };
    };
    const col = await collectJobs(dbApi, { config: multiConfig, fetchImpl: mockFetch, resumeSkills: ['Python'] });
    assert.equal(col.inserted, 3);

    // Lever missing JD fetch
    const leverDesc = await fetchMissingJobDescription(
      { url: 'https://jobs.lever.co/acme/12345678-abcd-ef01-2345-6789abcdef01', description: '' },
      async () => ({ ok: true, json: async () => ({ descriptionPlain: 'Full Lever description about Python and FastAPI backend services.' }) })
    );
    assert.match(leverDesc, /Full Lever description/);

    // LLM bullet rewriting + coverLetter
    const baseTailored = {
      name: 'Jane Doe',
      summary: 'Python engineer.',
      skills: ['Python', 'FastAPI'],
      experience: [{ role: 'Dev', company: 'Co', bullets: [{ text: 'Built APIs in Python.' }] }],
      tailorSummary: 'base',
    };
    const refined = await refineWithLlmFallback(baseTailored, { title: 'Backend Dev', company: 'Acme', description: 'Python' }, {
      providers: [{ name: 'gemini', model: 'gemini-3.1-flash-lite', apiKey: 'k', url: 'https://example.test/chat/completions' }],
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                summary: 'Focused Python engineer.',
                tailorSummary: 'Tightened for Acme.',
                bullets: ['Architected and built APIs in Python.'],
                coverLetter: 'My Python and FastAPI work matches Acme closely.',
              }),
            },
          }],
        }),
      }),
    });
    assert.equal(refined.tailored.experience[0].bullets[0].text, 'Architected and built APIs in Python.');
    assert.match(refined.tailored.coverLetter, /matches Acme/);

    // Guardrail rejects hallucinated/altered metrics in bullet rewrites
    assert.equal(
      isSafeBulletRewrite('Improved rendering performance by 30%.', 'Optimized rendering speed by 30%.'),
      true
    );
    assert.equal(
      isSafeBulletRewrite('Improved rendering performance by 30%.', 'Boosted rendering performance by 80%.'),
      false
    );
    assert.equal(
      isSafeBulletRewrite('Improved rendering performance by 30%.', 'Improved rendering performance.'),
      false
    );
    assert.equal(
      isSafeBulletRewrite('Built APIs.', 'Built APIs serving 100000 users daily.'),
      false
    );

    // 1-page PDF overflow guardrail shrinks long resume automatically
    const longBullet = 'Built scalable Python backend services and optimized SQL queries across distributed systems for real-time workloads. '.repeat(4);
    const bigResume = {
      name: 'Overflow Candidate',
      headline: 'Software Engineer',
      email: 'a@b.com',
      phone: '1234567890',
      location: 'Remote',
      links: ['github.com/test'],
      summary: longBullet,
      skills: ['Python', 'FastAPI', 'React', 'SQL', 'Docker', 'AWS', 'Node.js', 'TypeScript'],
      experience: [
        { role: 'Engineer', company: 'Co 1', period: '2024', bullets: [{ text: longBullet }, { text: longBullet }, { text: longBullet }] },
        { role: 'Intern', company: 'Co 2', period: '2023', bullets: [{ text: longBullet }, { text: longBullet }, { text: longBullet }] },
      ],
      projects: [
        { name: 'Proj 1', tech: 'Python', bullets: [{ text: longBullet }, { text: longBullet }] },
        { name: 'Proj 2', tech: 'FastAPI', bullets: [{ text: longBullet }] },
      ],
      education: [{ degree: 'B.Tech', institution: 'Uni', period: '2022-2026' }],
      certifications: ['Cert 1', 'Cert 2'],
    };
    const pdfOut = await renderResumePdf(bigResume, path.join(tempRoot, 'big.pdf'));
    assert.equal(pdfOut.pages, 1);
    assert.notEqual(pdfOut.layout, 'normal');
  } finally {
    dbApi.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Telegram reply-to-resolve, match-score sorting, and Basic Auth middleware', async () => {
  const dbApi = createDatabase(':memory:');
  const sentMessages = [];
  const telegram = createTelegramClient({
    token: 'tok',
    chatId: '777',
    fetchImpl: async (url, init) => {
      sentMessages.push({ url, body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 55 } }) };
    },
  });

  const server = await startTestServer(dbApi, {
    telegram,
    auth: { user: 'admin', password: 'secret' },
  });

  try {
    // 1. /api/health stays open; protected routes require Basic Auth
    const health = await fetch(`${server.baseUrl}/api/health`);
    assert.equal(health.status, 200);

    const unauth = await fetch(`${server.baseUrl}/api/jobs`);
    assert.equal(unauth.status, 401);

    const authHeader = `Basic ${Buffer.from('admin:secret').toString('base64')}`;

    // 2. Match-score sorting
    dbApi.insertJob({ url: 'https://a.test/1', source: 'M', company: 'A', title: 'Low', matchScore: 45 });
    const high = dbApi.insertJob({ url: 'https://a.test/2', source: 'M', company: 'B', title: 'High', matchScore: 95 });
    const sortedRes = await fetch(`${server.baseUrl}/api/jobs?sort=score`, {
      headers: { Authorization: authHeader },
    });
    assert.equal(sortedRes.status, 200);
    const { jobs } = await sortedRes.json();
    assert.equal(jobs[0].title, 'High');

    // 3. Telegram issue alert tracks message_id -> jobId; replying resolves + saves QA memory
    dbApi.transitionJob(high.id, JOB_STATUS.APPROVED);
    const pausedJob = dbApi.transitionJob(high.id, JOB_STATUS.PAUSED_ON_ISSUE, {
      issueNote: 'Unknown required question: Notice period?',
    });
    const alert = await telegram.sendIssueAlert(pausedJob, dbApi);
    assert.equal(alert.sent, true);

    const replyRes = await telegram.handleMessageReply(dbApi, {
      chat: { id: 777 },
      text: '15 days',
      reply_to_message: { message_id: alert.messageId },
    });
    assert.equal(replyRes.handled, true);
    assert.equal(dbApi.getJobById(high.id).status, JOB_STATUS.READY_TO_RESUME);
    assert.equal(dbApi.findQaAnswer('What is your notice period?'), '15 days');
    assert.ok(sentMessages.some((m) => m.body.text?.includes('READY_TO_RESUME')));
  } finally {
    await server.close();
    dbApi.close();
  }
});
