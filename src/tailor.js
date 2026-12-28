import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { JOB_STATUS } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MASTER_RESUME_PATH = path.resolve(__dirname, '../config/master_resume.json');
const DEFAULT_RESUMES_DIR = path.resolve(__dirname, '../data/resumes');

export function loadMasterResume(resumePath = DEFAULT_MASTER_RESUME_PATH) {
  return JSON.parse(fs.readFileSync(resumePath, 'utf-8'));
}

export function loadMasterResumeFromDbOrFile(dbApi, resumePath = DEFAULT_MASTER_RESUME_PATH) {
  if (dbApi && typeof dbApi.getAppData === 'function') {
    const stored = dbApi.getAppData('master_resume');
    if (stored && typeof stored === 'object') return stored;
  }
  return loadMasterResume(resumePath);
}

function stripHtml(html = '') {
  return String(html)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(text = '') {
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9.+#-]+/)
    .filter((w) => w.length >= 2);
}

/**
 * Fetch full description for Greenhouse, Lever, or Ashby jobs when only list metadata was stored.
 */
export async function fetchMissingJobDescription(job, fetchImpl = fetch) {
  if (job.description && job.description.trim().length >= 40) {
    return job.description;
  }

  const url = String(job.url || '');

  const ghMatch = url.match(/greenhouse\.io\/([^/]+)\/jobs\/(\d+)/i);
  if (ghMatch) {
    const [, boardToken, externalId] = ghMatch;
    try {
      const apiUrl = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(boardToken)}/jobs/${encodeURIComponent(externalId)}`;
      const res = await fetchImpl(apiUrl, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) return job.description || '';
      const data = await res.json();
      return stripHtml(data.content || '').slice(0, 6000);
    } catch {
      return job.description || '';
    }
  }

  const leverMatch = url.match(/jobs\.lever\.co\/([^/]+)\/([a-f0-9-]+)/i);
  if (leverMatch) {
    const [, site, postingId] = leverMatch;
    try {
      const apiUrl = `https://api.lever.co/v0/postings/${encodeURIComponent(site)}/${encodeURIComponent(postingId)}`;
      const res = await fetchImpl(apiUrl, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) return job.description || '';
      const data = await res.json();
      return stripHtml(data.descriptionPlain || data.description || '').slice(0, 6000);
    } catch {
      return job.description || '';
    }
  }

  const ashbyMatch = url.match(/jobs\.ashbyhq\.com\/([^/]+)\/([a-f0-9-]+)/i);
  if (ashbyMatch) {
    const [, board, postingId] = ashbyMatch;
    try {
      const apiUrl = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board)}`;
      const res = await fetchImpl(apiUrl, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) return job.description || '';
      const data = await res.json();
      const match = (data.jobs || []).find((j) => j.id === postingId);
      return stripHtml(match?.descriptionPlain || match?.descriptionHtml || '').slice(0, 6000);
    } catch {
      return job.description || '';
    }
  }

  return job.description || '';
}

/**
 * Deterministically rank and select verified skills, bullets, and projects from master_resume.json.
 */
export function selectTailoredContent(masterResume, job) {
  const jdText = `${job.title || ''} ${job.description || ''}`.toLowerCase();
  const jdTokens = new Set(tokenize(jdText));

  function matchesSkillOrTag(haystack, term) {
    const normalized = String(term || '').toLowerCase().trim();
    if (!normalized) return false;
    const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9+#])${escaped}([^a-z0-9+#]|$)`, 'i').test(haystack);
  }

  const matchedSkills = [];
  const otherSkills = [];
  for (const skill of masterResume.skills || []) {
    const isHit =
      matchesSkillOrTag(jdText, skill) ||
      tokenize(skill).some((tok) => jdTokens.has(tok));
    if (isHit) {
      matchedSkills.push(skill);
    } else {
      otherSkills.push(skill);
    }
  }
  const orderedSkills = [...matchedSkills, ...otherSkills].slice(0, 12);

  function scoreBullet(bullet) {
    const tags = (bullet.tags || []).map((t) => t.toLowerCase());
    const textTokens = tokenize(bullet.text);
    let score = 0;
    for (const tag of tags) {
      if (matchesSkillOrTag(jdText, tag)) score += 3;
    }
    for (const tok of textTokens) {
      if (jdTokens.has(tok)) score += 1;
    }
    return score;
  }

  let selectedBulletCount = 0;
  const tailoredExperience = (masterResume.experience || []).map((exp) => {
    const ranked = (exp.bullets || [])
      .map((b, idx) => ({ ...b, idx, _score: scoreBullet(b) }))
      .sort((a, b) => b._score - a._score || a.idx - b.idx)
      .slice(0, 3);
    selectedBulletCount += ranked.length;
    return { ...exp, bullets: ranked };
  });

  const tailoredProjects = (masterResume.projects || [])
    .map((proj, idx) => {
      const ranked = (proj.bullets || [])
        .map((b, bIdx) => ({ ...b, bIdx, _score: scoreBullet(b) }))
        .sort((a, b) => b._score - a._score || a.bIdx - b.bIdx)
        .slice(0, 2);
      const totalScore = ranked.reduce((sum, b) => sum + b._score, 0);
      return { ...proj, bullets: ranked, idx, _score: totalScore };
    })
    .sort((a, b) => b._score - a._score || a.idx - b.idx)
    .slice(0, 2);

  const summary = job.title
    ? `${masterResume.summary} Targeted for ${job.title} at ${job.company}.`
    : masterResume.summary;

  const topSkillsNote = matchedSkills.length
    ? `Highlighted skills: ${matchedSkills.slice(0, 5).join(', ')}`
    : `Used core skill profile (${orderedSkills.slice(0, 4).join(', ')})`;

  const tailorSummary = `${topSkillsNote}; ranked ${selectedBulletCount} experience bullets for ${job.title}`;

  return {
    name: masterResume.name,
    headline: masterResume.headline,
    email: masterResume.email,
    phone: masterResume.phone,
    location: masterResume.location,
    links: masterResume.links || [],
    summary,
    skills: orderedSkills,
    experience: tailoredExperience,
    projects: tailoredProjects,
    education: masterResume.education || [],
    certifications: masterResume.certifications || [],
    tailorSummary,
  };
}

function toChatCompletionsUrl(baseUrl) {
  const cleaned = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  return cleaned.endsWith('/chat/completions') ? cleaned : `${cleaned}/chat/completions`;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip personal contact details (name, email, phone, location, URLs) before sending text to free-tier LLMs.
 */
export function stripPiiForLlm(text, tailored = {}) {
  let redacted = String(text || '');
  const exactValues = [
    tailored.name,
    tailored.email,
    tailored.phone,
    tailored.location,
    ...(tailored.links || []),
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 3);

  for (const val of exactValues) {
    redacted = redacted.replace(new RegExp(escapeRegex(val), 'gi'), '[REDACTED]');
  }

  redacted = redacted
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL]')
    .replace(/(?:\+?\d[\d\s().-]{7,}\d)/g, '[PHONE]')
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '[URL]');

  return redacted;
}

/**
 * Resolve configured OpenAI-compatible LLM providers in fallback order (default: Gemini -> Groq -> OpenAI).
 * Uses lightweight free-tier models by default for Gemini and Groq.
 */
export function getConfiguredLlmProviders(env = process.env) {
  const definitions = {
    gemini: {
      name: 'gemini',
      apiKey: env.GEMINI_API_KEY,
      model: env.GEMINI_MODEL || 'gemini-3.1-flash-lite',
      url: toChatCompletionsUrl(
        env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai'
      ),
    },
    groq: {
      name: 'groq',
      apiKey: env.GROQ_API_KEY,
      model: env.GROQ_MODEL || 'openai/gpt-oss-20b',
      url: toChatCompletionsUrl(
        env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1'
      ),
    },
    openai: {
      name: 'openai',
      apiKey: env.OPENAI_API_KEY,
      model: env.OPENAI_MODEL || 'gpt-4o-mini',
      url: toChatCompletionsUrl(
        env.OPENAI_BASE_URL || 'https://api.openai.com/v1'
      ),
    },
  };

  const order = String(env.LLM_PROVIDER_ORDER || 'gemini,groq,openai')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const seen = new Set();
  const providers = [];
  for (const name of order) {
    if (seen.has(name)) continue;
    seen.add(name);
    const def = definitions[name];
    if (def && String(def.apiKey || '').trim()) {
      providers.push({
        name: def.name,
        apiKey: String(def.apiKey).trim(),
        model: String(def.model).trim(),
        url: def.url,
      });
    }
  }
  return providers;
}

function parseJsonObject(raw = '') {
  const trimmed = String(raw).trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  return JSON.parse(unfenced);
}

function extractNumbers(text = '') {
  return new Set(
    (String(text).match(/\d+(?:[.,]\d+)*/g) || []).map((n) => n.replace(/,/g, ''))
  );
}

/**
 * Guardrail for LLM bullet rewrites: rejects rewrites that invent/alter/drop numbers or bloat length.
 */
export function isSafeBulletRewrite(original = '', rewritten = '') {
  const orig = String(original || '').trim();
  const next = String(rewritten || '').trim();
  if (!orig || !next) return false;
  if (next.length > Math.max(280, Math.round(orig.length * 1.8))) return false;

  const origNums = extractNumbers(orig);
  const nextNums = extractNumbers(next);
  if (origNums.size !== nextNums.size) return false;
  for (const num of origNums) {
    if (!nextNums.has(num)) return false;
  }
  return true;
}

function buildDeterministicCoverLetter(tailored, job) {
  const topSkills = (tailored.skills || []).slice(0, 4).join(', ');
  const rolePart = job.title ? `${job.title} role` : 'open role';
  const companyPart = job.company ? ` at ${job.company}` : '';
  return [
    `I am interested in the ${rolePart}${companyPart}, where my background in ${topSkills || 'software engineering'} directly aligns with the work.`,
    `I focus on building reliable, well-structured applications and continuously sharpening my fundamentals across projects and coursework.`,
  ].join(' ');
}

/**
 * Refine resume summary, experience bullet phrasing, and short cover letter / "why this company" answer
 * using configured LLM providers in order (Gemini -> Groq -> OpenAI).
 * Strips personal contact details before calling external APIs and falls back cleanly on any failure.
 */
export async function refineWithLlmFallback(tailored, job, options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const providers = options.providers || getConfiguredLlmProviders(env);
  const fallbackCoverLetter = buildDeterministicCoverLetter(tailored, job);
  if (!providers.length) {
    return {
      tailored: { ...tailored, coverLetter: tailored.coverLetter || fallbackCoverLetter },
      llmProvider: null,
    };
  }

  const safeSummary = stripPiiForLlm(tailored.summary, tailored);
  const safeJd = stripPiiForLlm((job.description || '').slice(0, 1500), tailored);
  const originalBullets = (tailored.experience || []).flatMap((exp, expIdx) =>
    (exp.bullets || []).map((b, bIdx) => ({ expIdx, bIdx, text: stripPiiForLlm(b.text, tailored) }))
  );

  const prompt = [
    'You are tailoring a resume strictly from verified candidate facts.',
    'Do NOT invent new skills, companies, numbers, or claims. Preserve every number and fact exactly.',
    `Job Title: ${job.title} at ${job.company}`,
    `Job Description Excerpt: ${safeJd}`,
    `Current Candidate Summary: ${safeSummary}`,
    `Candidate Top Skills: ${(tailored.skills || []).join(', ')}`,
    originalBullets.length
      ? `Experience Bullets (keep exact same count = ${originalBullets.length}):\n${originalBullets
          .map((b, i) => `${i + 1}. ${b.text}`)
          .join('\n')}`
      : null,
    'Return ONLY valid JSON with keys:',
    '- "summary" (2 concise sentences)',
    '- "tailorSummary" (1 short sentence describing alignment)',
    originalBullets.length ? `- "bullets" (array of ${originalBullets.length} tightened bullet strings)` : null,
    '- "coverLetter" (2-3 concise sentences answering "Why this company / role?" using only verified facts)',
  ]
    .filter(Boolean)
    .join('\n');

  for (const provider of providers) {
    try {
      const res = await fetchImpl(provider.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify({
          model: provider.model,
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.2,
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (!res.ok) {
        console.warn(`[Tailor] ${provider.name} (${provider.model}) returned HTTP ${res.status}; trying next provider.`);
        continue;
      }

      const data = await res.json();
      const content = data.choices?.[0]?.message?.content;
      if (!content) {
        console.warn(`[Tailor] ${provider.name} returned empty content; trying next provider.`);
        continue;
      }

      const parsed = parseJsonObject(content);
      const nextSummary =
        typeof parsed.summary === 'string' && parsed.summary.trim()
          ? parsed.summary.trim()
          : tailored.summary;
      const nextTailorSummary =
        typeof parsed.tailorSummary === 'string' && parsed.tailorSummary.trim()
          ? parsed.tailorSummary.trim()
          : tailored.tailorSummary;
      const nextCoverLetter =
        typeof parsed.coverLetter === 'string' && parsed.coverLetter.trim()
          ? parsed.coverLetter.trim()
          : fallbackCoverLetter;

      let nextExperience = tailored.experience;
      if (
        Array.isArray(parsed.bullets) &&
        originalBullets.length > 0 &&
        parsed.bullets.length === originalBullets.length &&
        parsed.bullets.every((b) => typeof b === 'string' && b.trim())
      ) {
        let cursor = 0;
        nextExperience = (tailored.experience || []).map((exp) => ({
          ...exp,
          bullets: (exp.bullets || []).map((b) => {
            const rewritten = parsed.bullets[cursor].trim();
            const originalText = originalBullets[cursor].text;
            cursor += 1;
            if (!isSafeBulletRewrite(originalText, rewritten)) {
              console.warn(`[Tailor] Rejected unsafe bullet rewrite from ${provider.name}; keeping original verified bullet.`);
              return b;
            }
            return { ...b, text: rewritten };
          }),
        }));
      }

      return {
        tailored: {
          ...tailored,
          summary: nextSummary,
          tailorSummary: nextTailorSummary,
          coverLetter: nextCoverLetter,
          experience: nextExperience,
        },
        llmProvider: provider.name,
      };
    } catch (err) {
      console.warn(`[Tailor] ${provider.name} (${provider.model}) failed: ${err.message}; trying next provider.`);
    }
  }

  return {
    tailored: { ...tailored, coverLetter: tailored.coverLetter || fallbackCoverLetter },
    llmProvider: null,
  };
}

const PDF_LAYOUTS = Object.freeze([
  { name: 'normal', marginY: 42, marginX: 48, nameSize: 18, headlineSize: 10.5, contactSize: 9, headingSize: 10.5, headingGap: 0.55, ruleGap: 0.35, bodySize: 9.5, bulletSize: 9.3, expGap: 0.35, projGap: 0.3, lineGap: 1.5 },
  { name: 'compact', marginY: 32, marginX: 40, nameSize: 16, headlineSize: 9.6, contactSize: 8.4, headingSize: 9.6, headingGap: 0.38, ruleGap: 0.25, bodySize: 8.6, bulletSize: 8.4, expGap: 0.22, projGap: 0.2, lineGap: 1.0 },
  { name: 'ultra', marginY: 24, marginX: 32, nameSize: 14.5, headlineSize: 8.8, contactSize: 7.8, headingSize: 8.8, headingGap: 0.26, ruleGap: 0.16, bodySize: 7.9, bulletSize: 7.7, expGap: 0.14, projGap: 0.12, lineGap: 0.6 },
]);

function renderPdfWithLayout(tailored, outputPath, layout) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'LETTER',
      bufferPages: true,
      margins: {
        top: layout.marginY,
        bottom: layout.marginY,
        left: layout.marginX,
        right: layout.marginX,
      },
    });
    const stream = fs.createWriteStream(outputPath);
    let pageCount = 1;

    stream.on('finish', () => resolve({ outputPath, pages: pageCount, layout: layout.name }));
    stream.on('error', reject);
    doc.on('error', reject);
    doc.pipe(stream);

    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    const sectionHeading = (title) => {
      doc.moveDown(layout.headingGap);
      doc
        .font('Helvetica-Bold')
        .fontSize(layout.headingSize)
        .fillColor('#0f172a')
        .text(title.toUpperCase());
      const y = doc.y + 1;
      doc
        .moveTo(doc.page.margins.left, y)
        .lineTo(doc.page.margins.left + pageWidth, y)
        .lineWidth(0.75)
        .strokeColor('#cbd5e1')
        .stroke();
      doc.moveDown(layout.ruleGap);
    };

    // Header
    doc.font('Helvetica-Bold').fontSize(layout.nameSize).fillColor('#0f172a').text(tailored.name);
    if (tailored.headline) {
      doc.font('Helvetica').fontSize(layout.headlineSize).fillColor('#334155').text(tailored.headline);
    }
    const contactParts = [
      tailored.email,
      tailored.phone,
      tailored.location,
      ...(tailored.links || []),
    ].filter(Boolean);
    doc.font('Helvetica').fontSize(layout.contactSize).fillColor('#475569').text(contactParts.join('  •  '));

    // Summary
    if (tailored.summary) {
      sectionHeading('Summary');
      doc.font('Helvetica').fontSize(layout.bodySize).fillColor('#1e293b').text(tailored.summary, {
        lineGap: layout.lineGap,
      });
    }

    // Skills
    if (tailored.skills?.length) {
      sectionHeading('Skills');
      doc
        .font('Helvetica')
        .fontSize(layout.bodySize)
        .fillColor('#1e293b')
        .text(tailored.skills.join('  •  '), { lineGap: layout.lineGap });
    }

    // Experience
    if (tailored.experience?.length) {
      sectionHeading('Experience');
      for (const exp of tailored.experience) {
        doc
          .font('Helvetica-Bold')
          .fontSize(layout.headingSize - 0.5)
          .fillColor('#0f172a')
          .text(`${exp.role} — ${exp.company}`, { continued: true });
        doc
          .font('Helvetica')
          .fontSize(layout.contactSize)
          .fillColor('#475569')
          .text(`   (${[exp.period, exp.location].filter(Boolean).join(' • ')})`);
        for (const bullet of exp.bullets || []) {
          doc
            .font('Helvetica')
            .fontSize(layout.bulletSize)
            .fillColor('#1e293b')
            .text(`•  ${bullet.text}`, { indent: 10, lineGap: layout.lineGap });
        }
        doc.moveDown(layout.expGap);
      }
    }

    // Projects
    if (tailored.projects?.length) {
      sectionHeading('Projects');
      for (const proj of tailored.projects) {
        doc
          .font('Helvetica-Bold')
          .fontSize(layout.headingSize - 0.5)
          .fillColor('#0f172a')
          .text(proj.name, { continued: Boolean(proj.tech) });
        if (proj.tech) {
          doc.font('Helvetica').fontSize(layout.contactSize).fillColor('#475569').text(`  (${proj.tech})`);
        }
        for (const bullet of proj.bullets || []) {
          doc
            .font('Helvetica')
            .fontSize(layout.bulletSize)
            .fillColor('#1e293b')
            .text(`•  ${bullet.text}`, { indent: 10, lineGap: layout.lineGap });
        }
        doc.moveDown(layout.projGap);
      }
    }

    // Education
    if (tailored.education?.length) {
      sectionHeading('Education');
      for (const edu of tailored.education) {
        doc
          .font('Helvetica-Bold')
          .fontSize(layout.bulletSize + 0.4)
          .fillColor('#0f172a')
          .text(`${edu.degree} — ${edu.institution}`, { continued: Boolean(edu.period) });
        if (edu.period) {
          doc.font('Helvetica').fontSize(layout.contactSize).fillColor('#475569').text(`  (${edu.period})`);
        }
      }
    }

    // Certifications
    if (tailored.certifications?.length) {
      sectionHeading('Certifications');
      for (const cert of tailored.certifications) {
        doc
          .font('Helvetica')
          .fontSize(layout.bulletSize)
          .fillColor('#1e293b')
          .text(`•  ${cert}`, { indent: 10, lineGap: layout.lineGap });
      }
    }

    pageCount = doc.bufferedPageRange().count;
    doc.end();
  });
}

/**
 * Render tailored resume content into an ATS-friendly PDF.
 * Automatically retries with tighter layout presets if content overflows past 1 page.
 */
export async function renderResumePdf(tailored, outputPath) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  let lastResult = null;
  for (const layout of PDF_LAYOUTS) {
    lastResult = await renderPdfWithLayout(tailored, outputPath, layout);
    if (lastResult.pages <= 1) {
      return { ...lastResult, overflow: false };
    }
  }
  console.warn(`[Tailor] Warning: ${path.basename(outputPath)} still spans ${lastResult.pages} pages after ultra layout.`);
  return { ...lastResult, overflow: true };
}

/**
 * Tailor resume for a job ID, render PDF, and persist path/summary to SQLite.
 */
export async function tailorJob(dbApi, jobId, options = {}) {
  const existing = dbApi.getJobById(jobId);
  if (!existing) {
    const err = new Error(`Job ${jobId} not found`);
    err.code = 'NOT_FOUND';
    throw err;
  }

  const fetchImpl = options.fetchImpl || fetch;
  const masterResume =
    options.masterResume ||
    loadMasterResumeFromDbOrFile(dbApi, options.masterResumePath);
  const resumesDir = options.resumesDir || DEFAULT_RESUMES_DIR;

  const fullDescription = await fetchMissingJobDescription(existing, fetchImpl);
  const jobWithDesc = { ...existing, description: fullDescription };

  let tailored = selectTailoredContent(masterResume, jobWithDesc);
  let llmProvider = null;
  if (options.useLlm !== false) {
    const refined = await refineWithLlmFallback(tailored, jobWithDesc, {
      fetchImpl,
      env: options.env,
      providers: options.providers,
    });
    tailored = refined.tailored;
    llmProvider = refined.llmProvider;
  }

  const fileName = `resume_${jobId}.pdf`;
  const outputPath = path.join(resumesDir, fileName);
  const pdfResult = await renderResumePdf(tailored, outputPath);
  const coverLetter = tailored.coverLetter || buildDeterministicCoverLetter(tailored, jobWithDesc);

  let updatedJob = dbApi.setJobResume(jobId, {
    resumePath: outputPath,
    tailorSummary: tailored.tailorSummary,
    coverLetter,
    description: fullDescription,
  });

  if (updatedJob.status === JOB_STATUS.DISCOVERED) {
    updatedJob = dbApi.transitionJob(jobId, JOB_STATUS.AWAITING_APPROVAL, {
      note: 'Tailored PDF ready for approval',
    });
  }

  return {
    job: updatedJob,
    resumePath: outputPath,
    tailorSummary: tailored.tailorSummary,
    coverLetter,
    pdfPages: pdfResult.pages,
    pdfLayout: pdfResult.layout,
    llmProvider,
  };
}

/**
 * Tailor all AWAITING_APPROVAL jobs that do not yet have a generated resume PDF.
 */
export async function tailorPendingJobs(dbApi, options = {}) {
  const pending = dbApi.listUntailoredPendingJobs(options.limit || 15);
  const results = [];
  const errors = [];

  for (const job of pending) {
    try {
      const tailored = await tailorJob(dbApi, job.id, options);
      results.push(tailored);
    } catch (err) {
      errors.push({ jobId: job.id, message: err.message });
    }
  }

  return {
    processed: pending.length,
    tailored: results.length,
    errors,
    jobs: results.map((r) => r.job),
  };
}
