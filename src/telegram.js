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

  async function sendIssueAlert(job) {
    if (!isConfigured()) {
      return { sent: false, reason: 'Telegram not configured' };
    }

    const text = [
      `⚠️ Paused on issue (not canceled): ${job.title} — ${job.company}`,
      `Issue: ${job.issue_note || 'Needs user attention'}`,
      `URL: ${job.url}`,
      `Resolve in dashboard: http://localhost:${process.env.PORT || 3000}`,
    ].join('\n');

    const result = await callJson('sendMessage', {
      chat_id: String(chatId),
      text,
    });
    return { sent: true, messageId: result.message_id };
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
      }).catch(() => {});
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
    }).catch(() => {});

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
      }).catch(() => {});
    }

    return { handled: true, job, nextStatus };
  }

  function startPoller(dbApi, { onNotify } = {}) {
    if (!isConfigured()) {
      return { stop: () => {} };
    }

    let running = true;
    let offset = 0;

    (async function pollLoop() {
      while (running) {
        try {
          const updates = await callJson('getUpdates', {
            offset,
            timeout: 20,
            allowed_updates: ['callback_query'],
          });

          for (const update of updates) {
            offset = Math.max(offset, update.update_id + 1);
            if (update.callback_query) {
              await handleCallbackQuery(dbApi, update.callback_query, { onNotify });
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
    startPoller,
  };
}
