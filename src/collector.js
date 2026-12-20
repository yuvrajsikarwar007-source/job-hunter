import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JOB_STATUS } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '../config/sources.json');

export function loadSourcesConfig(configPath = DEFAULT_CONFIG_PATH) {
  const raw = fs.readFileSync(configPath, 'utf-8');
  return JSON.parse(raw);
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

const TRACKING_PARAMS = new Set([
  'gh_src',
  'lever-source',
  'ref',
  'referer',
  'referrer',
  'source',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
]);

/**
 * Strip tracking query parameters and hash fragments so duplicate job postings normalize to one URL.
 */
export function normalizeJobUrl(rawUrl = '') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    for (const key of Array.from(parsed.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    return parsed.toString().replace(/\/+$/, (m) => (parsed.pathname === '/' ? '/' : m));
  } catch {
    return trimmed;
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesKeyword(text, keyword) {
  const kw = String(keyword || '').trim().toLowerCase();
  if (!kw) return false;
  const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(kw)}([^a-z0-9]|$)`, 'i');
  return pattern.test(text);
}

/**
 * Score and filter a normalized job against configured include/exclude keywords and locations.
 */
export function evaluateJob(job, filters = {}) {
  const includeKeywords = (filters.includeKeywords || []).map((k) => k.toLowerCase());
  const excludeKeywords = (filters.excludeKeywords || []).map((k) => k.toLowerCase());
  const locations = (filters.locations || []).map((l) => l.toLowerCase());

  const titleLower = job.title.toLowerCase();
  const bodyLower = `${job.title} ${job.description}`.toLowerCase();
  const locationLower = (job.location || '').toLowerCase();

  for (const blocked of excludeKeywords) {
    if (blocked && matchesKeyword(titleLower, blocked)) {
      return { accepted: false, reason: `Excluded keyword: ${blocked}`, score: 0 };
    }
  }

  let matchedIncludes = 0;
  let titleMatches = 0;
  for (const kw of includeKeywords) {
    if (!kw) continue;
    if (matchesKeyword(bodyLower, kw)) matchedIncludes += 1;
    if (matchesKeyword(titleLower, kw)) titleMatches += 1;
  }

  if (includeKeywords.length > 0 && matchedIncludes === 0) {
    return { accepted: false, reason: 'No include keywords matched', score: 0 };
  }

  if (filters.requireTitleMatch && includeKeywords.length > 0 && titleMatches === 0) {
    return { accepted: false, reason: 'No include keywords matched in job title', score: 0 };
  }

  const locationMatched =
    locations.length === 0 ||
    locations.some((loc) => loc && locationLower.includes(loc));

  if (!locationMatched) {
    return { accepted: false, reason: `Location mismatch: ${job.location}`, score: 0 };
  }

  const score = Math.min(100, 40 + matchedIncludes * 15 + (titleMatches > 0 ? 20 : 0));

  return { accepted: true, reason: 'Matched', score };
}

async function fetchJson(url, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { 'User-Agent': 'job-hunter/0.1 (personal job tracker)' },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url}`);
  }
  return response.json();
}

async function fetchSourceJobs(source, fetchImpl) {
  if (source.type === 'remotive') {
    const data = await fetchJson(source.url, fetchImpl);
    return (data.jobs || []).map((item) => ({
      url: item.url,
      source: source.name,
      company: item.company_name || 'Unknown',
      title: item.title || 'Untitled Role',
      location: item.candidate_required_location || 'Remote',
      description: stripHtml(item.description).slice(0, 4000),
    }));
  }

  if (source.type === 'greenhouse') {
    const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(source.boardToken)}/jobs`;
    const data = await fetchJson(url, fetchImpl);
    return (data.jobs || []).map((item) => ({
      url: item.absolute_url,
      source: source.name,
      company: source.boardToken,
      title: item.title || 'Untitled Role',
      location: item.location?.name || '',
      description: stripHtml(item.content || '').slice(0, 4000),
    }));
  }

  if (source.type === 'lever') {
    const url = `https://api.lever.co/v0/postings/${encodeURIComponent(source.site)}?mode=json`;
    const data = await fetchJson(url, fetchImpl);
    return (Array.isArray(data) ? data : []).map((item) => ({
      url: item.hostedUrl,
      source: source.name,
      company: source.site,
      title: item.text || 'Untitled Role',
      location: item.categories?.location || '',
      description: stripHtml(item.descriptionPlain || item.description).slice(0, 4000),
    }));
  }

  throw new Error(`Unsupported source type: ${source.type}`);
}

/**
 * Fetch jobs from all enabled sources, filter/score them, and store new jobs in SQLite.
 */
export async function collectJobs(dbApi, options = {}) {
  const config = options.config || loadSourcesConfig(options.configPath);
  const fetchImpl = options.fetchImpl || fetch;
  const enabledSources = (config.sources || []).filter((s) => s.enabled);

  const summary = {
    sourcesChecked: enabledSources.length,
    fetched: 0,
    matched: 0,
    inserted: 0,
    duplicates: 0,
    newJobs: [],
    errors: [],
  };

  for (const source of enabledSources) {
    try {
      const allJobs = await fetchSourceJobs(source, fetchImpl);
      const jobs =
        Number(source.maxJobs) > 0 ? allJobs.slice(0, Number(source.maxJobs)) : allJobs;
      summary.fetched += jobs.length;

      let insertedFromSource = 0;
      const maxNew = Number(source.maxNew) > 0 ? Number(source.maxNew) : Infinity;

      for (const job of jobs) {
        if (insertedFromSource >= maxNew) break;
        const normalizedUrl = normalizeJobUrl(job.url);
        if (!normalizedUrl) continue;
        const evaluation = evaluateJob(job, config.filters);
        if (!evaluation.accepted) continue;

        summary.matched += 1;
        const res = dbApi.insertJob({
          ...job,
          url: normalizedUrl,
          matchScore: evaluation.score,
          status: JOB_STATUS.AWAITING_APPROVAL,
        });

        if (res.inserted) {
          insertedFromSource += 1;
          summary.inserted += 1;
          summary.newJobs.push({
            id: res.id,
            title: job.title,
            company: job.company,
            matchScore: evaluation.score,
          });
        } else {
          summary.duplicates += 1;
        }
      }
    } catch (err) {
      summary.errors.push({ source: source.name, message: err.message });
    }
  }

  if (summary.inserted > 0 && typeof dbApi.createNotification === 'function') {
    const preview = summary.newJobs
      .slice(0, 3)
      .map((j) => `${j.title} @ ${j.company}`)
      .join(', ');
    const more = summary.inserted > 3 ? ` (+${summary.inserted - 3} more)` : '';
    const notification = dbApi.createNotification({
      type: 'JOBS_FOUND',
      title: `Found ${summary.inserted} new matching job${summary.inserted === 1 ? '' : 's'}`,
      message: `${preview}${more}`,
      jobId: summary.newJobs[0]?.id ?? null,
    });
    options.onNotify?.(notification);
  }

  return summary;
}
