import fs from 'node:fs';
import path from 'node:path';
import { DATA } from './store.js';
import { runAutoPipeline } from './auto_pipeline.js';
import { listScheduledShorts, getHistoryStats } from './scheduler.js';
import { getYouTubeStatus } from './youtube_api.js';

const CONFIG_FILE = path.join(DATA, 'telegram.json');

export function loadTelegramConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch {
      return {};
    }
  }
  return {};
}

export function saveTelegramConfig(cfg) {
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
}

export function getTelegramToken() {
  const cfg = loadTelegramConfig();
  return (process.env.TELEGRAM_BOT_TOKEN || cfg.botToken || '').trim();
}

export function getAllowedChatId() {
  const cfg = loadTelegramConfig();
  return cfg.allowedChatId || process.env.TELEGRAM_ALLOWED_CHAT_ID || null;
}

/**
 * Call Telegram Bot API helper
 */
async function callTelegram(method, body = {}) {
  const token = getTelegramToken();
  if (!token) throw new Error('Telegram Bot Token is not configured.');

  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const data = await res.json();
  if (!data.ok) throw new Error(data.description || `Telegram API error on ${method}`);
  return data.result;
}

export async function sendTelegramMessage(chatId, text, opts = {}) {
  try {
    return await callTelegram('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: opts.disablePreview ?? true,
      ...opts,
    });
  } catch (err) {
    console.error(`[telegram] Failed to send message to ${chatId}:`, err.message);
  }
}

export async function testTelegramToken(token) {
  const res = await fetch(`https://api.telegram.org/bot${token.trim()}/getMe`);
  const data = await res.json();
  if (!data.ok) throw new Error(data.description || 'Invalid Bot Token');
  return data.result; // returns { id, is_bot, first_name, username }
}

let botPolling = false;
let pollSessionId = 0;
let lastUpdateId = 0;
let activeJobCount = 0;

export function isBotActive() {
  return botPolling;
}

/**
 * Start Long-Polling Telegram Bot Service
 */
export async function startTelegramBot() {
  const token = getTelegramToken();
  if (!token) {
    console.log('[telegram] Bot token not set. Polling inactive.');
    return;
  }

  const currentSession = ++pollSessionId;
  botPolling = true;

  try {
    const me = await testTelegramToken(token);
    console.log(`[telegram] Bot connected successfully as @${me.username}`);
  } catch (e) {
    console.warn(`[telegram] Bot authentication failed: ${e.message}`);
    botPolling = false;
    return;
  }

  pollUpdatesLoop(currentSession);
}

export function stopTelegramBot() {
  botPolling = false;
  pollSessionId++;
}

async function pollUpdatesLoop(session) {
  while (botPolling && session === pollSessionId) {
    try {
      const token = getTelegramToken();
      if (!token || session !== pollSessionId) {
        break;
      }

      const updates = await callTelegram('getUpdates', {
        offset: lastUpdateId + 1,
        timeout: 20,
      });

      if (session !== pollSessionId) break;

      if (Array.isArray(updates)) {
        for (const update of updates) {
          lastUpdateId = Math.max(lastUpdateId, update.update_id);
          try {
            await handleTelegramUpdate(update);
          } catch (handleErr) {
            console.error('[telegram] Error handling update:', handleErr.message);
          }
        }
      }
    } catch (err) {
      if (session !== pollSessionId) break;
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
}

async function handleTelegramUpdate(update) {
  const msg = update.message;
  if (!msg || !msg.text) return;

  const chatId = msg.chat.id;
  const text = msg.text.trim();
  const cfg = loadTelegramConfig();

  // Authorize user
  if (!cfg.allowedChatId) {
    cfg.allowedChatId = chatId;
    saveTelegramConfig(cfg);
    await sendTelegramMessage(
      chatId,
      `🔐 <b>Authorized!</b> This Telegram account is now connected as the sole controller of <b>The 1% Mindset</b> automation.`
    );
  } else if (String(cfg.allowedChatId) !== String(chatId)) {
    await sendTelegramMessage(chatId, `⛔ Unauthorized account.`);
    return;
  }

  // Handle Commands
  if (text === '/start') {
    await sendTelegramMessage(
      chatId,
      `👋 <b>Welcome to The 1% Mindset Autopilot Bot!</b>\n\n` +
        `Send me <b>any YouTube podcast link</b> directly from your phone (Share ➔ Telegram),\n` +
        `and I will automatically:\n` +
        `1. 🎧 Download & transcribe with Whisper\n` +
        `2. 🧠 AI-score viral moments (≥ 85 virality)\n` +
        `3. 🎨 Auto-render 9:16 Shorts with gold viral captions & hooks\n` +
        `4. 🚀 Auto-schedule them on YouTube for <b>US peak slots</b> (12 PM, 5:30 PM, 8:30 PM EST)\n\n` +
        `<b>Commands:</b>\n` +
        `/schedule - View upcoming scheduled Shorts\n` +
        `/records - View audit history (shared vs not shared)\n` +
        `/status - Check channel connection & queue\n` +
        `/help - Usage guide`
    );
    return;
  }

  if (text === '/records' || text === '/history') {
    const stats = getHistoryStats();
    if (!stats.totalClips) {
      await sendTelegramMessage(chatId, `📋 <b>No clips in audit history yet.</b>\nSend a podcast link to get started!`);
      return;
    }

    let msgText =
      `📋 <b>Sharing & Audit History</b>\n\n` +
      `• <b>Total Evaluated Moments:</b> ${stats.totalClips}\n` +
      `• <b>Shared to YouTube:</b> ✅ ${stats.sharedToYt}\n` +
      `• <b>Saved Locally (Ready):</b> 📁 ${stats.readyLocal}\n` +
      `• <b>Skipped (Below Threshold):</b> ⏭️ ${stats.skipped}\n\n` +
      `<b>Recent Clips:</b>\n`;

    stats.records.slice(0, 5).forEach((r, idx) => {
      const icon = r.status === 'shared' ? '✅' : r.status === 'not_shared_ready' ? '📁' : '⏭️';
      msgText += `\n${idx + 1}. ${icon} <b>${escapeHtml(r.clipTitle)}</b> (Score: <b>${r.score}</b>)\n` +
        `   Status: <i>${r.status === 'shared' ? 'Shared on YouTube' : r.status === 'not_shared_ready' ? 'Saved locally' : 'Skipped'}</i>\n` +
        `   Reason: ${escapeHtml(r.shareReason)}\n`;
      if (r.videoUrl) msgText += `   🔗 <a href="${r.videoUrl}">YouTube Link</a>\n`;
    });

    await sendTelegramMessage(chatId, msgText, { disablePreview: true });
    return;
  }

  if (text === '/status') {
    const yt = getYouTubeStatus();
    const scheduled = listScheduledShorts().filter((s) => !s.isPast);
    await sendTelegramMessage(
      chatId,
      `📊 <b>System Status</b>\n\n` +
        `• <b>Channel:</b> The 1% Mindset\n` +
        `• <b>YouTube API:</b> ${yt.connected ? `✅ Connected (${yt.channel?.title || 'Active'})` : '⚠️ Not connected'}\n` +
        `• <b>Active Processing Jobs:</b> ${activeJobCount}\n` +
        `• <b>Upcoming Scheduled Shorts:</b> ${scheduled.length}\n`
    );
    return;
  }

  if (text === '/schedule') {
    const scheduled = listScheduledShorts().filter((s) => !s.isPast);
    if (!scheduled.length) {
      await sendTelegramMessage(chatId, `📅 <b>No upcoming scheduled Shorts.</b>\nSend a podcast link to generate and queue some!`);
      return;
    }

    const items = scheduled
      .slice(0, 8)
      .map(
        (s, idx) =>
          `<b>${idx + 1}.</b> <b>${escapeHtml(s.title)}</b>\n` +
          `   🕒 <b>${s.usDateLabel} EST</b> (<i>${s.istDateLabel} IST</i>)\n` +
          `   Status: ${s.status === 'scheduled' ? '✅ Scheduled on YouTube' : '📁 Ready locally'}`
      )
      .join('\n\n');

    await sendTelegramMessage(chatId, `📅 <b>Upcoming Scheduled US Shorts:</b>\n\n${items}`);
    return;
  }

  if (text === '/help') {
    await sendTelegramMessage(
      chatId,
      `💡 <b>How To Use:</b>\n\n` +
        `1. Open YouTube on your phone and find a podcast (Joe Rogan, Huberman, Lex Fridman, etc.).\n` +
        `2. Tap <b>Share</b> ➔ <b>Telegram</b> ➔ Select this bot.\n` +
        `3. The bot will automatically handle the entire process and notify you when your Shorts are scheduled!\n`
    );
    return;
  }

  // Check if message contains a YouTube link
  const ytMatch = text.match(/(https?:\/\/(?:www\.)?(?:youtube\.com\/watch\?v=[\w-]+|youtu\.be\/[\w-]+)[\w\-._~:/?#[\]@!$&'()*+,;=]*)/i);
  if (ytMatch) {
    const targetUrl = ytMatch[1];
    activeJobCount++;

    await sendTelegramMessage(
      chatId,
      `📥 <b>Podcast Link Received!</b>\n` +
        `🔗 <code>${escapeHtml(targetUrl)}</code>\n\n` +
        `🚀 <i>Starting zero-touch autopilot for The 1% Mindset...</i>`
    );

    // Run pipeline in background
    runAutoPipeline(targetUrl, {
      minScore: 85,
      maxClips: 6,
      onProgress: (p) => {
        // Send updates for major milestones
        if (p.pct === 15 || p.pct === 45 || p.pct === 85) {
          sendTelegramMessage(chatId, `⏳ <b>${p.message}</b> (${p.pct}%)`);
        }
      },
    })
      .then(async (res) => {
        activeJobCount = Math.max(0, activeJobCount - 1);
        let summaryText =
          `🎉 <b>Autopilot Run Complete!</b>\n\n` +
          `🎙️ <b>Episode:</b> ${escapeHtml(res.podcastTitle || 'Podcast')}\n` +
          `🔥 <b>Viral Moments Picked:</b> ${res.greenlitCount}\n` +
          `🎬 <b>Shorts Rendered:</b> ${res.renderedCount}\n\n` +
          `<b>US Peak Publishing Schedule:</b>\n`;

        res.scheduled.forEach((s, idx) => {
          summaryText += `\n<b>${idx + 1}. ${escapeHtml(s.title)}</b> (Score: <b>${s.score}</b>)\n` + `   🕒 <b>${s.usLabel}</b>\n`;
          if (s.videoUrl) summaryText += `   🔗 <a href="${s.videoUrl}">View on YouTube</a>\n`;
        });

        summaryText += `\n✨ <i>Videos will publish automatically on YouTube!</i>`;
        await sendTelegramMessage(chatId, summaryText, { disablePreview: true });
      })
      .catch(async (err) => {
        activeJobCount = Math.max(0, activeJobCount - 1);
        await sendTelegramMessage(chatId, `❌ <b>Autopilot Failed:</b>\n<code>${escapeHtml(err.message)}</code>`);
      });

    return;
  }

  await sendTelegramMessage(chatId, `❓ Send me a valid YouTube podcast link (e.g., <code>https://youtu.be/...</code>) to begin.`);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
