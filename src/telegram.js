import fs from 'node:fs';
import path from 'node:path';
import { JOB_STATUS } from './db.js';

/**
 * Create a lightweight Telegram Bot API client for sending tailored PDFs and handling Approve/Skip callbacks.
 */
export function createTelegramClient(options = {}) {
  const token = options.token ?? process.env.TELEGRAM_BOT_TOKEN ?? '';
  const chatId = options.chatId ?? process.env.TELEGRAM_CHAT_ID ?? '';
  const fetchImpl = options.fetchImpl || fetch;

  const isConfigured = () => Boolean(String(token).trim() && String(chatId).trim());
  const apiUrl = (method) => `https://api.telegram.org/bot${token}/${method}`;

  async function callJson(method, body) {
    const res = await fetchImpl(apiUrl(method), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.description || `Telegram ${method} failed (${res.status})`);
    }
    return data.result;
  }

  function buildApprovalCaption(job) {
    const lines = [
      `${job.title} — ${job.company}`,
      `Location: ${job.location || 'Unspecified'}`,
      job.match_score !== null ? `Match Score: ${job.match_score}%` : null,
      job.tailor_summary ? `Tailored: ${job.tailor_summary}` : null,
      `Link: ${job.url}`,
    ].filter(Boolean);
    return lines.join('\n').slice(0, 1000);
  }

  function buildApprovalKeyboard(job) {
    return {
      inline_keyboard: [
        [
          { text: '✅ Approve', callback_data: `approve:${job.id}` },
          { text: '❌ Skip', callback_data: `skip:${job.id}` },
        ],
        [{ text: '🔗 Open Listing', url: job.url }],
      ],
    };
  }

  async function sendJobForApproval(job) {
    if (!isConfigured()) {
      return { sent: false, reason: 'Telegram not configured' };
    }

    const caption = buildApprovalCaption(job);
    const replyMarkup = buildApprovalKeyboard(job);

    if (job.resume_path && fs.existsSync(job.resume_path)) {
      const fileBuffer = fs.readFileSync(job.resume_path);
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append(
        'document',
        new Blob([fileBuffer], { type: 'application/pdf' }),
        path.basename(job.resume_path)
      );
      form.append('caption', caption);
      form.append('reply_markup', JSON.stringify(replyMarkup));

      const res = await fetchImpl(apiUrl('sendDocument'), {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(30000),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.description || `Telegram sendDocument failed (${res.status})`);
      }
      return { sent: true, messageId: data.result.message_id, withPdf: true };
    }

    const result = await callJson('sendMessage', {
      chat_id: String(chatId),
      text: caption,
      reply_markup: replyMarkup,
    });
    return { sent: true, messageId: result.message_id, withPdf: false };
  }

  function getDashboardBaseUrl() {
    if (process.env.PUBLIC_URL && String(process.env.PUBLIC_URL).trim()) {
      return String(process.env.PUBLIC_URL).trim().replace(/\/+$/, '');
    }
    const host =
      process.env.HOST && process.env.HOST !== '0.0.0.0' ? process.env.HOST : 'localhost';
    return `http://${host}:${process.env.PORT || 3000}`;
  }

  function rememberIssueMessage(dbApi, messageId, job) {
    if (!dbApi || typeof dbApi.getAppData !== 'function' || typeof dbApi.setAppData !== 'function') {
      return;
    }
    if (!messageId || !job?.id) return;
    const map = dbApi.getAppData('telegram_issue_messages', {}) || {};
    map[String(messageId)] = {
      jobId: job.id,
      issueNote: job.issue_note || '',
      createdAt: new Date().toISOString(),
    };
    const entries = Object.entries(map).slice(-50);
    dbApi.setAppData('telegram_issue_messages', Object.fromEntries(entries));
  }

  async function sendIssueAlert(job, dbApi = null) {
    if (!isConfigured()) {
      return { sent: false, reason: 'Telegram not configured' };
    }

    const text = [
      `⚠️ Paused on issue (not canceled): ${job.title} — ${job.company}`,
      `Job ID: #${job.id}`,
      `Issue: ${job.issue_note || 'Needs user attention'}`,
      `URL: ${job.url}`,
      `Reply to this message with your answer (or send /resolve ${job.id} <answer>), or open: ${getDashboardBaseUrl()}`,
    ].join('\n');

    const result = await callJson('sendMessage', {
      chat_id: String(chatId),
      text,
    });
    rememberIssueMessage(dbApi, result?.message_id, job);
    return { sent: true, messageId: result.message_id };
  }

  function extractSingleQuestionPattern(issueNote = '') {
    const match = String(issueNote).match(/^Unknown required question:\s*(.+)$/i);
    return match ? match[1].trim() : '';
  }

  async function handleMessageReply(dbApi, message, { onNotify } = {}) {
    const senderChatId = String(message?.chat?.id ?? '');
    if (String(chatId) && senderChatId && senderChatId !== String(chatId)) {
      return { handled: false, reason: 'Unauthorized chat' };
    }

    const text = String(message?.text || '').trim();
    if (!text) return { handled: false, reason: 'Empty message' };

    let jobId = null;
    let resolution = text;
    let issueNote = '';

    const cmdMatch = text.match(/^\/resolve\s+#?(\d+)\s+(.+)$/i);
    if (cmdMatch) {
      jobId = Number(cmdMatch[1]);
      resolution = cmdMatch[2].trim();
    } else if (message?.reply_to_message?.message_id) {
      const map =
        typeof dbApi.getAppData === 'function'
          ? dbApi.getAppData('telegram_issue_messages', {}) || {}
          : {};
      const entry = map[String(message.reply_to_message.message_id)];
      if (entry?.jobId) {
        jobId = Number(entry.jobId);
        issueNote = entry.issueNote || '';
      } else {
        const replyText = String(message.reply_to_message.text || '');
        const idMatch = replyText.match(/Job ID:\s*#?(\d+)/i);
        if (idMatch) jobId = Number(idMatch[1]);
      }
    }

    if (!Number.isInteger(jobId) || jobId <= 0 || !resolution) {
      return { handled: false, reason: 'No matching paused job referenced' };
    }

    const existing = dbApi.getJobById(jobId);
    if (!existing) return { handled: false, reason: `Job ${jobId} not found` };
    if (existing.status !== JOB_STATUS.PAUSED_ON_ISSUE) {
      return { handled: false, reason: `Job ${jobId} is ${existing.status}, not PAUSED_ON_ISSUE` };
    }

    const pattern = extractSingleQuestionPattern(issueNote || existing.issue_note || '');
    let savedQa = null;
    if (pattern && typeof dbApi.upsertQa === 'function') {
      savedQa = dbApi.upsertQa(pattern, resolution);
    }

    const job = dbApi.transitionJob(jobId, JOB_STATUS.READY_TO_RESUME, {
      userResolution: resolution,
      note: `Resolved via Telegram: ${resolution}`,
    });

    const notification = dbApi.createNotification({
      type: JOB_STATUS.READY_TO_RESUME,
      title: `Telegram resolved: ${job.title}`,
      message: `${job.company} — ${resolution}`,
      jobId: job.id,
    });
    onNotify?.(notification);

    await callJson('sendMessage', {
      chat_id: String(chatId),
      text: `✅ Job #${job.id} (${job.title}) set to READY_TO_RESUME.${savedQa ? ` Saved to Q&A memory ("${pattern}").` : ''}`,
    }).catch((err) => {
      console.error('[Telegram] Confirmation reply failed:', err.message);
    });

    return { handled: true, job, savedQa };
  }

  async function handleCallbackQuery(dbApi, callbackQuery, { onNotify } = {}) {
    const senderChatId = String(callbackQuery.message?.chat?.id ?? '');
    if (String(chatId) && senderChatId && senderChatId !== String(chatId)) {
      return { handled: false, reason: 'Unauthorized chat' };
    }

    const data = String(callbackQuery.data || '');
    const [action, rawId] = data.split(':');
    const jobId = Number(rawId);
    if (!Number.isInteger(jobId) || (action !== 'approve' && action !== 'skip')) {
      return { handled: false, reason: 'Unknown callback action' };
    }

    const nextStatus = action === 'approve' ? JOB_STATUS.APPROVED : JOB_STATUS.SKIPPED;
    let job;
    try {
      job = dbApi.transitionJob(jobId, nextStatus, {
        note: `${action === 'approve' ? 'Approved' : 'Skipped'} via Telegram`,
      });
    } catch (err) {
      await callJson('answerCallbackQuery', {
        callback_query_id: callbackQuery.id,
        text: err.message.slice(0, 180),
        show_alert: true,
      }).catch((cbErr) => {
        console.error(`[Telegram] answerCallbackQuery error alert failed for job ${jobId}:`, cbErr.message);
      });
      return { handled: false, reason: err.message };
    }

    const notification = dbApi.createNotification({
      type: nextStatus,
      title: `Telegram: ${nextStatus} — ${job.title}`,
      message: `${job.company} updated via Telegram button`,
      jobId: job.id,
    });
    onNotify?.(notification);

    await callJson('answerCallbackQuery', {
      callback_query_id: callbackQuery.id,
      text: action === 'approve' ? 'Approved for applying!' : 'Skipped job.',
    }).catch((cbErr) => {
      console.error(`[Telegram] answerCallbackQuery failed for job ${job.id}:`, cbErr.message);
    });

    if (callbackQuery.message?.message_id) {
      await callJson('editMessageReplyMarkup', {
        chat_id: String(chatId),
        message_id: callbackQuery.message.message_id,
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: action === 'approve' ? '✅ Approved' : '❌ Skipped',
                callback_data: 'noop',
              },
              { text: '🔗 Open Listing', url: job.url },
            ],
          ],
        },
      }).catch((editErr) => {
        console.error(`[Telegram] editMessageReplyMarkup failed for job ${job.id}:`, editErr.message);
      });
    }

    return { handled: true, job, nextStatus };
  }

  function startPoller(dbApi, { onNotify } = {}) {
    if (!isConfigured()) {
      return { stop: () => {} };
    }

    let running = true;
    const savedOffset =
      typeof dbApi?.getAppData === 'function'
        ? Number(dbApi.getAppData('telegram_offset', 0))
        : 0;
    let offset = Number.isFinite(savedOffset) && savedOffset > 0 ? savedOffset : 0;

    (async function pollLoop() {
      while (running) {
        try {
          const updates = await callJson('getUpdates', {
            offset,
            timeout: 20,
            allowed_updates: ['callback_query', 'message'],
          });

          for (const update of updates) {
            const nextOffset = Math.max(offset, update.update_id + 1);
            if (nextOffset !== offset) {
              offset = nextOffset;
              if (typeof dbApi?.setAppData === 'function') {
                dbApi.setAppData('telegram_offset', offset);
              }
            }
            if (update.callback_query) {
              await handleCallbackQuery(dbApi, update.callback_query, { onNotify });
            } else if (update.message) {
              await handleMessageReply(dbApi, update.message, { onNotify });
            }
          }
        } catch (err) {
          if (running) {
            console.error('[Telegram] Poll error:', err.message);
            await new Promise((r) => setTimeout(r, 3000));
          }
        }
      }
    })();

    return {
      stop: () => {
        running = false;
      },
    };
  }

  return {
    isConfigured,
    sendJobForApproval,
    sendIssueAlert,
    handleCallbackQuery,
    handleMessageReply,
    startPoller,
  };
}
