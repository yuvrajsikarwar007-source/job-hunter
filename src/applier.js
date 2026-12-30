import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { JOB_STATUS } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROFILE_PATH = path.resolve(__dirname, '../config/profile.json');
const DEFAULT_SCREENSHOTS_DIR = path.resolve(__dirname, '../data/screenshots');
const DEFAULT_BROWSER_PROFILE_DIR = path.resolve(__dirname, '../data/browser-profile');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

export function loadProfile(profilePath = DEFAULT_PROFILE_PATH) {
  return JSON.parse(fs.readFileSync(profilePath, 'utf-8'));
}

export function loadProfileFromDbOrFile(dbApi, profilePath = DEFAULT_PROFILE_PATH) {
  if (dbApi && typeof dbApi.getAppData === 'function') {
    const stored = dbApi.getAppData('profile');
    if (stored && typeof stored === 'object') return stored;
  }
  return loadProfile(profilePath);
}

export function resolveChromePath() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function detectAtsType(url = '') {
  const lower = String(url).toLowerCase();
  if (lower.includes('greenhouse.io')) return 'greenhouse';
  if (lower.includes('lever.co')) return 'lever';
  return 'generic';
}

/**
 * Match a form field's label/name/placeholder against profile.json, qa_memory, or job.user_resolution.
 */
export function resolveFieldValue(field, profile, dbApi, job = {}) {
  const rawLabel = String(field.label || field.placeholder || field.name || '').trim();
  const hay = `${field.label || ''} ${field.name || ''} ${field.placeholder || ''}`
    .toLowerCase()
    .replace(/\*/g, ' ')
    .trim();

  if (!hay) return null;

  const rules = [
    [/first[\s_-]*name/, profile.firstName],
    [/last[\s_-]*name|surname/, profile.lastName],
    [/full[\s_-]*name|your[\s_-]*name|^name$/, profile.fullName],
    [/e-?mail/, profile.email],
    [/phone|mobile|telephone/, profile.phone],
    [/linkedin/, profile.linkedin],
    [/github/, profile.github],
    [/portfolio|website|personal[\s_-]*url/, profile.portfolio],
    [/location|city|address/, profile.location],
    [/work[\s_-]*auth|authorized|eligible[\s_-]*to[\s_-]*work|legally/, profile.workAuthorization],
    [/sponsor|visa/, profile.requireSponsorship],
    [/notice[\s_-]*period/, profile.noticePeriod],
    [/salary|compensation|expected[\s_-]*ctc/, profile.expectedSalary],
    [/years?[\s_-]*(of)?[\s_-]*experience/, profile.yearsOfExperience],
    [/cover[\s_-]*letter|why[\s_-]*(do you want|this company|us|interest|join)/, job.cover_letter],
  ];

  for (const [pattern, value] of rules) {
    if (pattern.test(hay) && value !== undefined && String(value).trim() !== '') {
      return String(value).trim();
    }
  }

  if (dbApi && typeof dbApi.findQaAnswer === 'function') {
    const qaHit = dbApi.findQaAnswer(rawLabel);
    if (qaHit) return qaHit;
  }

  if (
    job.user_resolution &&
    job.issue_note &&
    rawLabel &&
    job.issue_note.toLowerCase().includes(rawLabel.toLowerCase())
  ) {
    return String(job.user_resolution).trim();
  }

  return null;
}

async function defaultBrowserLauncher({ headless = true, userDataDir = DEFAULT_BROWSER_PROFILE_DIR } = {}) {
  const executablePath = resolveChromePath();
  if (!executablePath) {
    throw new Error(
      'No Chrome/Brave/Chromium binary found. Set CHROME_PATH in .env to your browser executable.'
    );
  }
  fs.mkdirSync(userDataDir, { recursive: true });
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath,
    headless,
    viewport: { width: 1280, height: 900 },
  });
  const page = context.pages()[0] || (await context.newPage());
  return {
    page,
    close: () => context.close(),
  };
}

async function detectBlocker(page) {
  return page.evaluate(() => {
    const hasPassword = Boolean(document.querySelector('input[type="password"]'));
    if (hasPassword) {
      return 'Login required — sign in manually in the browser, then click Resolve & Resume.';
    }

    const captchaSelector = [
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha"]',
      'iframe[src*="turnstile"]',
      '.g-recaptcha',
      '.h-captcha',
      '[data-sitekey]',
    ].join(', ');
    if (document.querySelector(captchaSelector)) {
      return 'Human verification / CAPTCHA detected — complete it manually, then click Resolve & Resume.';
    }

    return null;
  });
}

async function extractFormFields(page) {
  return page.evaluate(() => {
    const form =
      document.querySelector('#application_form') ||
      document.querySelector('form[action*="apply"]') ||
      document.querySelector('form');
    const root = form || document.body;
    const elements = Array.from(root.querySelectorAll('input, textarea, select, [role="combobox"]'));
    const fields = [];
    const radioGroups = new Map();
    const seen = new Set();

    const getControlLabel = (el) => {
      let label = '';
      if (el.id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl) label = lbl.innerText || lbl.textContent || '';
      }
      if (!label) {
        const parentLabel = el.closest('label');
        if (parentLabel) label = parentLabel.innerText || parentLabel.textContent || '';
      }
      if (!label) {
        const prev = el.previousElementSibling;
        if (prev && prev.tagName.toLowerCase() === 'label') {
          label = prev.innerText || prev.textContent || '';
        }
      }
      if (!label) {
        label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.name || '';
      }
      return String(label || '').replace(/\s+/g, ' ').trim();
    };

    const getGroupLabel = (el) => {
      const fieldset = el.closest('fieldset');
      const legend = fieldset?.querySelector('legend');
      if (legend) return (legend.innerText || legend.textContent || '').replace(/\s+/g, ' ').trim();
      const container = el.closest('.application-question, .field, .form-group, [data-field]');
      if (container) {
        const lbl = container.querySelector('label, .text, .label, legend');
        if (lbl) return (lbl.innerText || lbl.textContent || '').replace(/\s+/g, ' ').trim();
      }
      return el.getAttribute('aria-label') || el.name || '';
    };

    for (let index = 0; index < elements.length; index += 1) {
      const el = elements[index];
      if (seen.has(el)) continue;
      seen.add(el);

      const tag = el.tagName.toLowerCase();
      const role = (el.getAttribute('role') || '').toLowerCase();
      const rawType = (el.getAttribute('type') || tag).toLowerCase();
      if (['hidden', 'submit', 'button', 'reset', 'file'].includes(rawType)) {
        continue;
      }

      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || el.disabled) {
        continue;
      }

      const selectorId = `job-hunter-field-${index}`;
      el.setAttribute('data-jh-field', selectorId);
      const selector = `[data-jh-field="${selectorId}"]`;

      if (rawType === 'radio') {
        const groupKey = el.name || `radio-${index}`;
        const optLabel = getControlLabel(el) || el.value || '';
        const isReq =
          el.required || el.getAttribute('aria-required') === 'true' || getGroupLabel(el).includes('*');
        if (!radioGroups.has(groupKey)) {
          radioGroups.set(groupKey, {
            selector,
            tag: 'input',
            type: 'radio',
            name: el.name || '',
            placeholder: '',
            label: getGroupLabel(el),
            currentValue: '',
            required: isReq,
            options: [],
          });
        }
        const group = radioGroups.get(groupKey);
        if (el.checked) group.currentValue = optLabel || el.value || 'checked';
        if (isReq) group.required = true;
        group.options.push({ selector, value: el.value || '', label: optLabel });
        continue;
      }

      if (rawType === 'checkbox') {
        const label = getControlLabel(el);
        const isRequired =
          el.required || el.getAttribute('aria-required') === 'true' || label.includes('*');
        fields.push({
          selector,
          tag: 'input',
          type: 'checkbox',
          name: el.name || '',
          placeholder: '',
          label,
          currentValue: el.checked ? 'checked' : '',
          required: isRequired,
        });
        continue;
      }

      const isCombobox =
        role === 'combobox' ||
        el.getAttribute('aria-autocomplete') === 'list' ||
        el.getAttribute('aria-autocomplete') === 'both' ||
        /select__input|react-select/i.test(`${el.className || ''} ${el.id || ''}`);

      const label = getControlLabel(el);
      const isRequired =
        el.required ||
        el.getAttribute('aria-required') === 'true' ||
        label.includes('*');

      fields.push({
        selector,
        tag,
        type: isCombobox ? 'combobox' : rawType,
        name: el.name || '',
        placeholder: el.getAttribute('placeholder') || '',
        label,
        currentValue: (el.value || '').trim(),
        required: isRequired,
      });
    }

    for (const group of radioGroups.values()) {
      fields.push(group);
    }

    return fields;
  });
}

function isTruthyAnswer(value = '') {
  return /^(yes|true|1|checked|agree|i agree|confirm|accept)$/i.test(String(value).trim());
}

function isFalsyAnswer(value = '') {
  return /^(no|false|0|unchecked|disagree|decline)$/i.test(String(value).trim());
}

async function pauseWithIssue(dbApi, job, { issueNote, screenshotPath, onPause }) {
  const updated = dbApi.transitionJob(job.id, JOB_STATUS.PAUSED_ON_ISSUE, {
    issueNote,
    screenshotPath,
    note: issueNote,
  });

  const notification = dbApi.createNotification({
    type: 'PAUSED_ON_ISSUE',
    title: `Paused: ${job.title}`,
    message: `${job.company} — ${issueNote}`,
    jobId: job.id,
  });
  onPause?.({ job: updated, notification });
  return { status: updated.status, job: updated, notification, screenshotPath, issueNote };
}

function stripUrlHash(rawUrl = '') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return trimmed.split('#')[0];
  }
}

/**
 * Check DOM validation errors, confirmation text, and non-hash URL change after clicking Submit.
 * Returns { verified, reason, errors } so failed/blocked submits are never marked SUBMITTED.
 */
export async function verifySubmission(page, urlBeforeSubmit = '', options = {}) {
  const before = stripUrlHash(urlBeforeSubmit);
  const pollMs = Number(options.pollMs ?? 500);
  const maxAttempts = Math.max(1, Number(options.maxAttempts ?? 4));

  let lastCheck = { hasConfirmation: false, confirmationMatch: '', errors: [] };

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const urlAfter = stripUrlHash(typeof page.url === 'function' ? page.url() : '');
    const urlChanged = Boolean(before && urlAfter && urlAfter !== before);

    const domCheck = await page
      .evaluate(() => {
        const isVisible = (el) => {
          if (!el) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
            return false;
          }
          const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          return !rect || rect.width > 0 || rect.height > 0;
        };

        const errors = [];
        const seen = new Set();
        const addError = (msg) => {
          const clean = String(msg || '').replace(/\s+/g, ' ').trim();
          if (!clean || seen.has(clean)) return;
          seen.add(clean);
          errors.push(clean.slice(0, 120));
        };

        // 1. HTML5 client-side validation failures
        const invalidControls = Array.from(
          document.querySelectorAll('form :invalid, form [aria-invalid="true"]')
        );
        for (const el of invalidControls) {
          if (!isVisible(el)) continue;
          const label =
            el.getAttribute('aria-label') ||
            el.getAttribute('placeholder') ||
            el.getAttribute('name') ||
            el.id ||
            'Required field';
          const msg = el.validationMessage || 'Invalid or missing value';
          addError(`${label}: ${msg}`);
        }

        // 2. Visible inline/banner error messages
        const errorSelectors = [
          '[role="alert"]',
          '.field_with_errors',
          '.field-error',
          '.validation-error',
          '.error-message',
          '.form-error',
          '.invalid-feedback',
          '.error',
        ].join(', ');
        for (const el of Array.from(document.querySelectorAll(errorSelectors))) {
          if (!isVisible(el)) continue;
          const text = el.innerText || el.textContent || '';
          if (text.trim()) addError(text);
        }

        // 3. Explicit submission confirmation phrasing (avoids matching "email confirmation" labels)
        const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ');
        const match = bodyText.match(
          /thank you(?:\s+for\s+(?:applying|your\s+application))?|application\s+(?:has\s+been\s+)?(?:submitted|received)|we(?:'ve|\s+have)\s+received\s+your\s+application|successfully\s+submitted|your\s+application\s+is\s+complete/i
        );

        return {
          hasConfirmation: Boolean(match),
          confirmationMatch: match ? match[0] : '',
          errors: errors.slice(0, 5),
        };
      })
      .catch(() => ({ hasConfirmation: false, confirmationMatch: '', errors: [] }));

    lastCheck = domCheck || { hasConfirmation: false, confirmationMatch: '', errors: [] };
    if (!Array.isArray(lastCheck.errors)) lastCheck.errors = [];

    // Validation/field errors always beat URL/text signals
    if (lastCheck.errors.length > 0) {
      return {
        verified: false,
        reason: `Submission blocked by validation/field error(s): ${lastCheck.errors.join('; ')}`,
        errors: lastCheck.errors,
      };
    }

    if (lastCheck.hasConfirmation) {
      return {
        verified: true,
        reason: `confirmed by text ("${lastCheck.confirmationMatch || 'confirmation'}")`,
        errors: [],
      };
    }

    if (urlChanged) {
      return {
        verified: true,
        reason: `confirmed by URL change (${urlAfter})`,
        errors: [],
      };
    }

    if (attempt < maxAttempts - 1 && pollMs > 0) {
      if (typeof page.waitForTimeout === 'function') {
        await page.waitForTimeout(pollMs).catch(() => {});
      } else {
        await new Promise((r) => setTimeout(r, pollMs));
      }
    }
  }

  return {
    verified: false,
    reason:
      'Clicked Submit, but no confirmation message or URL change was detected — verify screenshot before marking SUBMITTED.',
    errors: lastCheck.errors,
  };
}

/**
 * Run the Playwright form filler for an APPROVED or READY_TO_RESUME job.
 * Defaults to dryRun=true (fills form, uploads PDF, saves screenshot, pauses before Submit).
 */
export async function applyToJob(dbApi, jobId, options = {}) {
  const job = dbApi.getJobById(jobId);
  if (!job) {
    const err = new Error(`Job ${jobId} not found`);
    err.code = 'NOT_FOUND';
    throw err;
  }

  const allowedStatuses = new Set([
    JOB_STATUS.APPROVED,
    JOB_STATUS.READY_TO_RESUME,
    JOB_STATUS.READY_TO_SUBMIT,
  ]);
  if (!allowedStatuses.has(job.status)) {
    const err = new Error(
      `Job ${jobId} must be APPROVED, READY_TO_RESUME, or READY_TO_SUBMIT before applying (current: ${job.status})`
    );
    err.code = 'INVALID_TRANSITION';
    throw err;
  }

  const dryRun = options.dryRun !== undefined ? Boolean(options.dryRun) : process.env.DRY_RUN !== 'false';
  const headless = options.headless !== undefined ? Boolean(options.headless) : process.env.HEADLESS !== 'false';
  const profile = options.profile || loadProfileFromDbOrFile(dbApi, options.profilePath);
  const screenshotsDir = options.screenshotsDir || DEFAULT_SCREENSHOTS_DIR;
  const launcher = options.browserLauncher || defaultBrowserLauncher;
  const atsType = detectAtsType(job.url);

  fs.mkdirSync(screenshotsDir, { recursive: true });
  const browser = await launcher({ headless, userDataDir: options.userDataDir });

  try {
    const { page } = browser;
    await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 30000 });

    if (atsType === 'lever') {
      const applyLink = page.locator('a[href$="/apply"], a.postings-btn').first();
      if ((await applyLink.count()) > 0) {
        await applyLink.click().catch(() => {});
        await page.waitForLoadState('domcontentloaded').catch(() => {});
      }
    } else if (atsType === 'greenhouse') {
      const applyBtn = page.locator('#apply_button, a[href*="#app"]').first();
      if ((await applyBtn.count()) > 0) {
        await applyBtn.click().catch(() => {});
      }
    }

    const blocker = await detectBlocker(page);
    if (blocker) {
      const screenshotPath = path.join(screenshotsDir, `job_${job.id}_blocker.png`);
      await page.screenshot({ path: screenshotPath, fullPage: true });
      return await pauseWithIssue(dbApi, job, {
        issueNote: blocker,
        screenshotPath,
        onPause: options.onNotify,
      });
    }

    let uploadedResume = false;
    if (job.resume_path && fs.existsSync(job.resume_path)) {
      const fileInput = page.locator('input[type="file"]').first();
      if ((await fileInput.count()) > 0) {
        await fileInput.setInputFiles(job.resume_path);
        uploadedResume = true;
      }
    }

    const fields = await extractFormFields(page);
    const filledFields = [];
    const unknownRequired = [];

    for (const field of fields) {
      if (field.currentValue) continue;
      const value = resolveFieldValue(field, profile, dbApi, job);
      if (value) {
        if (field.type === 'radio' && Array.isArray(field.options)) {
          const target = value.toLowerCase();
          const matchedOption =
            field.options.find(
              (opt) =>
                opt.label.toLowerCase() === target || opt.value.toLowerCase() === target
            ) ||
            field.options.find(
              (opt) =>
                opt.label.toLowerCase().includes(target) ||
                opt.value.toLowerCase().includes(target)
            );
          if (matchedOption) {
            const optLocator = page.locator(matchedOption.selector);
            if (typeof optLocator.check === 'function') {
              await optLocator.check().catch(() => optLocator.click?.());
            } else {
              await optLocator.click?.();
            }
            filledFields.push(field.label || field.name);
          } else if (field.required) {
            unknownRequired.push(
              `${field.label || field.name || 'Radio field'} (no option matched "${value}")`
            );
          }
          continue;
        }

        if (field.type === 'checkbox') {
          const box = page.locator(field.selector);
          if (isTruthyAnswer(value)) {
            if (typeof box.check === 'function') {
              await box.check().catch(() => box.click?.());
            } else {
              await box.click?.();
            }
            filledFields.push(field.label || field.name);
          } else if (isFalsyAnswer(value)) {
            if (typeof box.uncheck === 'function') {
              await box.uncheck().catch(() => {});
            }
            filledFields.push(field.label || field.name);
          } else if (field.required) {
            unknownRequired.push(field.label || field.name || 'Required checkbox');
          }
          continue;
        }

        if (field.type === 'combobox') {
          const combo = page.locator(field.selector);
          await combo.click?.().catch(() => {});
          await combo.fill?.(value).catch(() => {});
          if (typeof page.waitForTimeout === 'function') {
            await page.waitForTimeout(250).catch(() => {});
          }
          const optionLoc = page
            .locator(`[role="option"]:has-text("${value.replace(/"/g, '\\"')}")`)
            .first?.();
          if (optionLoc && typeof optionLoc.count === 'function' && (await optionLoc.count().catch(() => 0)) > 0) {
            await optionLoc.click().catch(() => {});
          } else if (typeof page.keyboard?.press === 'function') {
            await page.keyboard.press('Enter').catch(() => {});
          }
          filledFields.push(field.label || field.name);
          continue;
        }

        if (field.tag === 'select') {
          await page.locator(field.selector).selectOption({ label: value }).catch(async () => {
            await page.locator(field.selector).selectOption(value).catch(() => {});
          });
        } else {
          await page.locator(field.selector).fill(value);
        }
        filledFields.push(field.label || field.name);
      } else if (field.required) {
        unknownRequired.push(field.label || field.name || 'Required field');
      }
    }

    if (unknownRequired.length > 0) {
      const cleaned = unknownRequired.map((q) => q.replace(/\*/g, '').trim()).filter(Boolean);
      const screenshotPath = path.join(screenshotsDir, `job_${job.id}_question.png`);
      await page.screenshot({ path: screenshotPath, fullPage: true });
      const issueNote =
        cleaned.length === 1
          ? `Unknown required question: ${cleaned[0]}`
          : `Unknown required questions (${cleaned.length}): ${cleaned.join('; ')}`;
      return await pauseWithIssue(dbApi, job, {
        issueNote,
        screenshotPath,
        onPause: options.onNotify,
      });
    }

    if (dryRun) {
      const screenshotPath = path.join(screenshotsDir, `job_${job.id}_dryrun.png`);
      await page.screenshot({ path: screenshotPath, fullPage: true });
      const summaryNote = `Dry-run filled ${filledFields.length} field(s)${uploadedResume ? ' + uploaded tailored PDF' : ''} (stopped before Submit).`;
      const ready = dbApi.transitionJob(job.id, JOB_STATUS.READY_TO_SUBMIT, {
        issueNote: null,
        screenshotPath,
        note: summaryNote,
      });
      const notification = dbApi.createNotification({
        type: 'DRY_RUN_READY',
        title: `Ready to submit: ${job.title}`,
        message: `${job.company} — ${summaryNote}`,
        jobId: job.id,
      });
      options.onNotify?.({ job: ready, notification });
      return {
        status: ready.status,
        job: ready,
        notification,
        screenshotPath,
        issueNote: summaryNote,
        filledFields,
        uploadedResume,
      };
    }

    const submitBtn = page
      .locator('button[type="submit"], input[type="submit"], button:has-text("Submit Application")')
      .first();
    if ((await submitBtn.count()) === 0) {
      const screenshotPath = path.join(screenshotsDir, `job_${job.id}_nosubmit.png`);
      await page.screenshot({ path: screenshotPath, fullPage: true });
      return await pauseWithIssue(dbApi, job, {
        issueNote: 'Could not locate Submit button — review screenshot and submit manually.',
        screenshotPath,
        onPause: options.onNotify,
      });
    }

    const urlBeforeSubmit = typeof page.url === 'function' ? page.url() : '';
    await submitBtn.click();
    await page.waitForLoadState('domcontentloaded').catch(() => {});

    const verification = await verifySubmission(page, urlBeforeSubmit, options.verifyOptions);

    if (!verification.verified) {
      const suffix = verification.errors.length > 0 ? 'validation_error' : 'unconfirmed';
      const screenshotPath = path.join(screenshotsDir, `job_${job.id}_${suffix}.png`);
      await page.screenshot({ path: screenshotPath, fullPage: true });
      return await pauseWithIssue(dbApi, job, {
        issueNote: verification.reason,
        screenshotPath,
        onPause: options.onNotify,
      });
    }

    const screenshotPath = path.join(screenshotsDir, `job_${job.id}_submitted.png`);
    await page.screenshot({ path: screenshotPath, fullPage: true });

    const submitted = dbApi.transitionJob(job.id, JOB_STATUS.SUBMITTED, {
      screenshotPath,
      note: `Submitted via ${atsType} runner (${filledFields.length} fields filled; ${verification.reason})`,
    });
    const notification = dbApi.createNotification({
      type: 'SUBMITTED',
      title: `Applied: ${job.title}`,
      message: `${job.company} — application submitted!`,
      jobId: job.id,
    });
    options.onNotify?.({ job: submitted, notification });

    return {
      status: submitted.status,
      job: submitted,
      notification,
      screenshotPath,
      filledFields,
      uploadedResume,
    };
  } catch (err) {
    let screenshotPath = null;
    try {
      screenshotPath = path.join(screenshotsDir, `job_${job.id}_error.png`);
      await browser.page.screenshot({ path: screenshotPath, fullPage: true });
    } catch {
      screenshotPath = null;
    }

    return await pauseWithIssue(dbApi, job, {
      issueNote: `Runner paused on error: ${err.message}`,
      screenshotPath,
      onPause: options.onNotify,
    });
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Process APPROVED and READY_TO_RESUME jobs sequentially, enforcing DAILY_APPLY_LIMIT for live submits.
 */
export async function runApprovedQueue(dbApi, options = {}) {
  const dryRun =
    options.dryRun !== undefined
      ? Boolean(options.dryRun)
      : process.env.DRY_RUN !== 'false';
  const dailyLimit = Math.max(
    1,
    Number(options.dailyLimit ?? process.env.DAILY_APPLY_LIMIT) || 5
  );
  const submittedToday =
    typeof dbApi.countSubmittedToday === 'function' ? dbApi.countSubmittedToday() : 0;
  const remaining = dryRun ? Number(options.limit || dailyLimit) : Math.max(0, dailyLimit - submittedToday);

  if (!dryRun && remaining === 0) {
    return {
      processed: 0,
      skippedForDailyLimit: true,
      submittedToday,
      dailyLimit,
      results: [],
    };
  }

  const maxBatch = Math.min(Number(options.limit || dailyLimit), remaining);
  const runnable = dbApi.listRunnableJobs(maxBatch, { includeReadyToSubmit: !dryRun });
  const results = [];

  for (const job of runnable) {
    const res = await applyToJob(dbApi, job.id, { ...options, dryRun });
    results.push({ jobId: job.id, status: res.status, issueNote: res.issueNote || null });
  }

  return {
    processed: runnable.length,
    skippedForDailyLimit: false,
    submittedToday:
      typeof dbApi.countSubmittedToday === 'function' ? dbApi.countSubmittedToday() : submittedToday,
    dailyLimit,
    results,
  };
}
