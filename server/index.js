import './env.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { db, save, saveNow, uid, dirs, projectDir, resumeProjectIds, resumeRenderIds, getUserLogoPath, saveUserLogoTarget, getBrandPrefs, setBrandPrefs } from './store.js';
import { analysisQueue, renderQueue } from './queue.js';
import { runAnalysis, sourceTranscript, maxDurationSec } from './pipeline.js';
import { renderClip, FILTERS, SIZES } from './render.js';
import { registerTask, unregisterTask, listTasks, cancelTask, cancelAllTasks } from './tasks.js';
import { clipWords, CAPTION_STYLES } from './captions.js';
import { describeClip, proofreadCaption } from './highlights.js';
import {
  ensureMusic,
  listMusic,
  getMusicFilePath,
  buildMusicFilename,
  deleteCustomMusic,
  isAllowedMusicExt,
  searchMusicCatalog,
  resolveCatalogTrackUrl,
  importCatalogTrack,
  importMusicFromUrl,
} from './music.js';
import { transcribeProvider } from './transcribe.js';
import { llmEnabled, llmProvider } from './llm.js';
import { sanitizeSettings } from './settings.js';
import { speak, ttsEnabled } from './tts.js';
import { tokenLimits, addUsage, blankUsage } from './usage.js';
import {
  youtubeEnabled,
  validateYouTubeUrl,
  hasYouTubeCookies,
  getYouTubeCookiesInfo,
  saveYouTubeCookies,
  deleteYouTubeCookies,
  testYouTubeCookies,
} from './youtube.js';
import {
  isYouTubeConfigured,
  isGoogleLoginConfigured,
  getGoogleLoginAuthUrl,
  exchangeGoogleLoginCode,
  getYouTubeStatus,
  getYouTubeAuthUrl,
  verifyYouTubeOAuthState,
  exchangeYouTubeCode,
  switchYouTubeChannel,
  disconnectYouTube,
  getYouTubeCredentials,
  saveYouTubeCredentials,
  uploadShortToYouTube,
} from './youtube_api.js';
import {
  isAuthEnabled,
  isRegistrationEnabled,
  getRequestUser,
  isRequestAuthenticated,
  registerUser,
  authenticateCredentials,
  createSessionCookie,
  clearSessionCookie,
  checkLoginRateLimit,
  recordLoginResult,
  signToken,
  verifyToken,
  escapeHtml,
  updateUserPassword,
  createAdminUser,
  listAllUsers,
  setUserActiveStatus,
  deleteUserAccount,
  seedDefaultAdmin,
  setUserTheme,
  ensureUserReferralCode,
} from './auth.js';
import {
  getWalletSummary,
  getCatalog,
  quoteCheckout,
  createRazorpayOrder,
  verifyRazorpayPayment,
  handleRazorpayWebhook,
  calcRenderCredits,
  chargeCredits,
  refundCredits,
  isRazorpayEnabled,
  adminAdjustCredits,
  deleteWallet,
  adminUpsertPlan,
  adminDeletePlan,
  adminUpsertCoupon,
  adminDeleteCoupon,
  adminBillingOverview,
  grantReferralBonus,
  markReferralPurchaseRewarded,
} from './billing.js';
import {
  createFeedback,
  listAllFeedback,
  listUserFeedback,
  updateFeedback,
  deleteFeedback,
} from './feedback.js';
import { runAutoPipeline } from './auto_pipeline.js';
import { getNextPeakSlots, getNextUsPeakSlots, listScheduledShorts, scheduleClipForYouTube, getHistoryStats } from './scheduler.js';
import {
  loadTelegramConfig,
  saveTelegramConfig,
  getTelegramToken,
  getAllowedChatId,
  testTelegramToken,
  startTelegramBot,
  stopTelegramBot,
  isBotActive,
} from './telegram_bot.js';

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
const PORT = Number(process.env.PORT || 3000);
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD_GB || 4) * 1024 ** 3;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.mp4': 'video/mp4', '.webm': 'video/webm', '.jpg': 'image/jpeg', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav',
  '.aac': 'audio/aac', '.ogg': 'audio/ogg',
};

// ---------- helpers ----------
const SEC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'referrer-policy': 'same-origin',
};

const send = (res, code, body, extraHeaders = {}) => {
  const s = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json', ...SEC_HEADERS, ...extraHeaders });
  res.end(s);
};
const fail = (res, code, msg, extraHeaders = {}) => send(res, code, { error: msg }, extraHeaders);

function requireAdmin(req, res) {
  if (!req.user || req.user.role !== 'admin') {
    fail(res, 403, 'Admin access required');
    return false;
  }
  return true;
}

async function readRawBody(req, limit = 1e6) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('Request too large');
    chunks.push(c);
  }
  return chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
}

async function readJSON(req, limit = 1e6) {
  const raw = await readRawBody(req, limit);
  return raw ? JSON.parse(raw) : {};
}

function serveFile(req, res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return fail(res, 404, 'Not found');
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
    if (range) {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${start}-${end}/${st.size}`, 'accept-ranges': 'bytes', 'content-length': end - start + 1, ...SEC_HEADERS });
      fs.createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'accept-ranges': 'bytes', 'cache-control': 'no-cache', ...SEC_HEADERS });
      fs.createReadStream(file).pipe(res);
    }
  });
}

const within = (base, target) => {
  const rel = path.relative(base, target);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

async function receiveFile(req, dest, limit) {
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > limit) req.destroy(new Error('File too large'));
  });
  await pipeline(req, fs.createWriteStream(dest));
  return size;
}

const publicClip = (c) => ({ ...c });
const publicProject = (p) => ({ ...p, clips: Object.values(db.clips).filter((c) => c.projectId === p.id).sort((a, b) => b.score - a.score).map(publicClip) });

function canAccessProject(user, p) {
  if (!p) return false;
  if (!user) return true;
  return p.userId === user.id || (!p.userId && user.id === 'admin');
}

function getOwnedProject(req, res, id) {
  const p = db.projects[id];
  if (!p || !canAccessProject(req.user, p)) {
    fail(res, 404, 'Project not found');
    return null;
  }
  return p;
}

function validSegments(segs, duration) {
  if (!Array.isArray(segs) || !segs.length || segs.length > 12) throw new Error('A clip needs 1 to 12 segments');
  let total = 0;
  const out = segs.map((g) => {
    const start = Number(g.start);
    const end = Number(g.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > duration + 0.5 || end - start < 1) {
      throw new Error('Each segment needs a start and end inside the video, at least 1 second long');
    }
    total += end - start;
    return { start: Math.round(start * 100) / 100, end: Math.min(duration, Math.round(end * 100) / 100) };
  });
  if (total > 600) throw new Error('Clips can be at most 10 minutes long');
  return out;
}

function merge(target, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object') merge(target[k], v);
    else target[k] = v;
  }
  return target;
}

const clipText = (clip) => {
  const t = sourceTranscript(clip.projectId);
  return clipWords(t, clip.segments).map((w) => w.w).join(' ');
};

// ---------- routes ----------
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern}$`), handler });

route('GET', '/api/health', async (req, res) => {
  send(res, 200, { ok: true, status: 'healthy', uptime: Math.round(process.uptime()) });
});

route('GET', '/api/auth/status', async (req, res) => {
  const user = req.user || getRequestUser(req);
  send(res, 200, {
    authEnabled: isAuthEnabled(),
    allowRegistration: isRegistrationEnabled(),
    googleEnabled: isGoogleLoginConfigured(),
    authenticated: Boolean(user),
    user,
  });
});

route('GET', '/api/auth/google', async (req, res, m, url) => {
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
    const redirect = url.searchParams.get('redirectUri');
    const authData = getGoogleLoginAuthUrl(host, redirect);
    if (url.searchParams.get('redirect') === '1') {
      res.writeHead(302, { Location: authData.url, ...SEC_HEADERS });
      return res.end();
    }
    send(res, 200, authData);
  } catch (err) {
    fail(res, 400, err.message);
  }
});

route('GET', '/api/auth/google/callback', async (req, res, m, url) => {
  const code = url.searchParams.get('code');
  const err = url.searchParams.get('error');
  const oauthState = url.searchParams.get('state');
  const oauthPayload = verifyYouTubeOAuthState(oauthState);
  if (!oauthPayload || oauthPayload.mode !== 'google_login') {
    res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', ...SEC_HEADERS });
    return res.end('<h2>Invalid or expired Google login state</h2><p>Please try signing in again.</p><p><a href="/">Back to Cliphunt</a></p>');
  }
  if (err) {
    res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', ...SEC_HEADERS });
    return res.end(`<h2>Google Sign-In failed</h2><p>${escapeHtml(err)}</p><p><a href="/">Back to Cliphunt</a></p>`);
  }
  if (!code) {
    res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', ...SEC_HEADERS });
    return res.end('<h2>Missing authorization code</h2><p><a href="/">Back to Cliphunt</a></p>');
  }
  try {
    // Use redirectUri from OAuth state to ensure it matches the authorization request
    const redirectUri = oauthPayload.redirectUri || `${(req.headers['x-forwarded-proto'] || 'http')}://${req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`}/api/auth/google/callback`;
    const { user, channel } = await exchangeGoogleLoginCode(code, redirectUri);
    const cookie = createSessionCookie(req, user);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': cookie, ...SEC_HEADERS });
    return res.end(`<!doctype html><html><body style="font-family:sans-serif;padding:30px;text-align:center"><h2>Signed in as ${escapeHtml(user.name)}</h2><p>${channel ? `YouTube channel "${escapeHtml(channel.title)}" linked!` : 'Workspace ready.'}</p><script>if (window.opener) { window.opener.postMessage({ type: 'google-login-success', user: ${JSON.stringify(user)} }, '*'); window.close(); } else { window.location.href = '/?google=connected'; }</script></body></html>`);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/html; charset=utf-8', ...SEC_HEADERS });
    return res.end(`<h2>Google login error</h2><p>${escapeHtml(e.message)}</p><p><a href="/">Back to Cliphunt</a></p>`);
  }
});

route('PATCH', '/api/auth/theme', async (req, res) => {
  if (!req.user) return fail(res, 401, 'Sign in required');
  const b = await readJSON(req);
  try {
    const result = setUserTheme(req.user, b.theme);
    send(res, 200, { ok: true, ...result });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('POST', '/api/auth/register', async (req, res) => {
  const rl = checkLoginRateLimit(req);
  if (!rl.allowed) {
    return fail(res, 429, `Too many attempts. Try again in ${rl.retrySec}s.`);
  }
  const b = await readJSON(req);
  try {
    const user = registerUser({ name: b.name, email: b.email, password: b.password, referralCode: b.referralCode });
    if (user.referredBy) {
      grantReferralBonus(user.id, 15, 'Referral signup bonus (+15 cr)', user.referredBy);
      grantReferralBonus(user.referredBy, 15, `Referral signup reward: ${user.name} (+15 cr)`, user.id);
    }
    recordLoginResult(rl.ip, true);
    send(res, 201, { ok: true, authenticated: true, user }, { 'set-cookie': createSessionCookie(req, user) });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('POST', '/api/auth/login', async (req, res) => {
  const rl = checkLoginRateLimit(req);
  if (!rl.allowed) {
    return fail(res, 429, `Too many failed login attempts. Try again in ${rl.retrySec}s.`);
  }
  const b = await readJSON(req);
  try {
    const user = authenticateCredentials({ email: b.email, password: b.password });
    if (!user) {
      recordLoginResult(rl.ip, false);
      return fail(res, 401, 'Invalid email or password');
    }
    recordLoginResult(rl.ip, true);
    send(res, 200, { ok: true, authenticated: true, user }, { 'set-cookie': createSessionCookie(req, user) });
  } catch (err) {
    fail(res, err.status || 403, err.message);
  }
});

route('POST', '/api/admin/login', async (req, res) => {
  const rl = checkLoginRateLimit(req);
  if (!rl.allowed) {
    return fail(res, 429, `Too many failed attempts. Try again in ${rl.retrySec}s.`);
  }
  const b = await readJSON(req);
  try {
    const user = authenticateCredentials({ email: b.email, password: b.password, requireRole: 'admin' });
    if (!user || user.role !== 'admin') {
      recordLoginResult(rl.ip, false);
      return fail(res, 401, 'Invalid admin credentials');
    }
    recordLoginResult(rl.ip, true);
    send(res, 200, { ok: true, authenticated: true, user }, { 'set-cookie': createSessionCookie(req, user) });
  } catch (err) {
    fail(res, err.status || 403, err.message);
  }
});

route('GET', '/api/public/catalog', async (req, res) => {
  const cat = getCatalog({ includeInactive: false });
  send(res, 200, { ...cat, razorpayEnabled: isRazorpayEnabled() });
});

route('POST', '/api/auth/logout', async (req, res) => {
  send(res, 200, { ok: true, authenticated: false }, { 'set-cookie': clearSessionCookie() });
});

route('POST', '/api/auth/password', async (req, res) => {
  const b = await readJSON(req);
  try {
    const user = updateUserPassword(req.user, {
      currentPassword: b.currentPassword,
      newPassword: b.newPassword,
    });
    send(res, 200, { ok: true, user });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('GET', '/api/config', async (req, res) => {
  const logoFile = getUserLogoPath(req.user?.id);
  const brandPrefs = getBrandPrefs(req.user?.id);
  send(res, 200, {
    transcribe: transcribeProvider(),
    llm: llmEnabled(),
    tts: ttsEnabled(),
    youtube: youtubeEnabled(),
    youtubeStatus: getYouTubeStatus(null, req.user),
    youtubeCookiesConfigured: hasYouTubeCookies(),
    llmProvider: llmProvider(),
    llmModel: process.env.OPENROUTER_MODEL || process.env.GEMINI_MODEL || process.env.ANTHROPIC_MODEL || '',
    autoFixCaptions: process.env.AUTO_FIX_CAPTIONS !== '0',
    maxDurationMin: Math.round(maxDurationSec() / 60),
    aspects: Object.keys(SIZES),
    filters: Object.keys(FILTERS),
    captionStyles: CAPTION_STYLES,
    logo: Boolean(logoFile),
    logoUrl: logoFile ? `/api/brand/logo?t=${Math.floor(fs.statSync(logoFile).mtimeMs)}` : null,
    brandPrefs,
    razorpay: isRazorpayEnabled(),
    tokenLimits: tokenLimits(),
  });
});

// ---------- billing, credits & razorpay ----------
route('GET', '/api/billing/status', async (req, res) => {
  send(res, 200, getWalletSummary(req.user));
});

route('POST', '/api/billing/quote', async (req, res) => {
  const b = await readJSON(req);
  try {
    send(res, 200, quoteCheckout(req.user, b));
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('POST', '/api/billing/order', async (req, res) => {
  const b = await readJSON(req);
  try {
    send(res, 200, await createRazorpayOrder(req.user, b));
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('POST', '/api/billing/verify', async (req, res) => {
  const b = await readJSON(req);
  try {
    verifyRazorpayPayment(req.user, b);
    const fullUser = listAllUsers().find((u) => u.id === req.user.id);
    if (fullUser?.referredBy && markReferralPurchaseRewarded(req.user.id)) {
      grantReferralBonus(fullUser.referredBy, 25, `Referral plan purchase reward: ${fullUser.name} (+25 cr)`, req.user.id);
      grantReferralBonus(req.user.id, 25, 'First plan referral bonus (+25 cr)', fullUser.referredBy);
    }
    send(res, 200, { ok: true, wallet: getWalletSummary(req.user) });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('POST', '/api/billing/webhook', async (req, res) => {
  try {
    const rawBody = await readRawBody(req);
    const result = handleRazorpayWebhook(rawBody, req.headers['x-razorpay-signature']);
    send(res, 200, result);
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('GET', '/api/music', async (req, res) => send(res, 200, listMusic()));

route('GET', '/api/music/catalog', async (req, res, m, url) => {
  try {
    const q = url.searchParams.get('q') || '';
    const mood = url.searchParams.get('mood') || 'Trending';
    const items = await searchMusicCatalog({ q, mood, limit: 40 });
    send(res, 200, { ok: true, items });
  } catch (e) {
    fail(res, 502, e.message);
  }
});

route('GET', '/api/music/catalog/preview', async (req, res, m, url) => {
  try {
    const filename = url.searchParams.get('file') || '';
    const { url: mp3Url } = await resolveCatalogTrackUrl(filename);
    const up = await fetch(mp3Url, { signal: AbortSignal.timeout(20000) });
    if (!up.ok) return fail(res, 502, `Preview stream failed (${up.status})`);
    const buf = Buffer.from(await up.arrayBuffer());
    res.writeHead(200, {
      'content-type': 'audio/mpeg',
      'content-length': buf.length,
      'cache-control': 'public, max-age=86400',
      ...SEC_HEADERS,
    });
    res.end(buf);
  } catch (e) {
    fail(res, 400, e.message);
  }
});

route('POST', '/api/music/import', async (req, res) => {
  try {
    const b = await readJSON(req);
    if (b.catalogFile) {
      const out = await importCatalogTrack(b.catalogFile);
      return send(res, 201, { ok: true, ...out });
    }
    if (b.url) {
      const out = await importMusicFromUrl(b.url, b.title || '', req.user);
      return send(res, 201, { ok: true, ...out });
    }
    return fail(res, 400, 'Specify catalogFile or audio URL to import');
  } catch (e) {
    fail(res, 400, e.message);
  }
});

const MAX_MUSIC_UPLOAD = 25 * 1024 * 1024; // 25 MB max audio track
async function handleMusicUpload(req, res, m, url) {
  const rawName = url.searchParams.get('name') || req.headers['x-file-name'] || 'track.mp3';
  if (!isAllowedMusicExt(rawName)) {
    return fail(res, 400, 'Unsupported audio format. Allowed: .mp3, .m4a, .wav, .aac, .ogg');
  }
  const destName = buildMusicFilename(rawName);
  const destPath = path.join(dirs.music, destName);
  try {
    fs.mkdirSync(dirs.music, { recursive: true });
    const size = await receiveFile(req, destPath, MAX_MUSIC_UPLOAD);
    if (size < 256) {
      fs.rmSync(destPath, { force: true });
      return fail(res, 400, 'Audio file appears empty');
    }
    const items = listMusic();
    const created = items.find((x) => x.id === destName) || { id: destName, name: destName };
    send(res, 201, { ok: true, track: created, music: items });
  } catch (e) {
    fs.rmSync(destPath, { force: true });
    fail(res, 400, e.message);
  }
}
route('PUT', '/api/music/upload', handleMusicUpload);
route('POST', '/api/music/upload', handleMusicUpload);

route('GET', '/api/music/([^/]+)', async (req, res, m) => {
  const file = getMusicFilePath(decodeURIComponent(m[1]));
  if (!file) return fail(res, 404, 'Music track not found');
  serveFile(req, res, file);
});

route('DELETE', '/api/music/([^/]+)', async (req, res, m) => {
  try {
    const music = deleteCustomMusic(decodeURIComponent(m[1]));
    send(res, 200, { ok: true, music });
  } catch (e) {
    fail(res, 400, e.message);
  }
});

route('GET', '/api/system/storage', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const stat = fs.statfsSync ? fs.statfsSync('.') : { bavail: 0, blocks: 0, bsize: 1 };
    const freeBytes = stat.bavail * stat.bsize;
    const totalBytes = stat.blocks * stat.bsize;
    const projDir = dirs.projects;
    let rawBytes = 0;
    let clipsBytes = 0;
    let orphanBytes = 0;
    let orphanCount = 0;

    if (fs.existsSync(projDir)) {
      for (const d of fs.readdirSync(projDir)) {
        const full = path.join(projDir, d);
        if (!fs.statSync(full).isDirectory()) continue;
        const isOrphan = !db.projects[d];
        if (isOrphan) orphanCount++;

        function scan(dir) {
          for (const f of fs.readdirSync(dir)) {
            const p = path.join(dir, f);
            const st = fs.statSync(p);
            if (st.isDirectory()) scan(p);
            else {
              if (isOrphan) orphanBytes += st.size;
              else if (f.startsWith('source.') || f.startsWith('proxy.') || f.endsWith('.part') || f.endsWith('.wav')) rawBytes += st.size;
              else if (f.endsWith('.mp4')) clipsBytes += st.size;
            }
          }
        }
        scan(full);
      }
    }

    send(res, 200, {
      ok: true,
      freeBytes,
      totalBytes,
      freeGb: (freeBytes / 1e9).toFixed(1),
      totalGb: (totalBytes / 1e9).toFixed(1),
      rawGb: (rawBytes / 1e9).toFixed(2),
      clipsGb: (clipsBytes / 1e9).toFixed(2),
      orphanGb: (orphanBytes / 1e9).toFixed(2),
      orphanCount,
      projectCount: Object.keys(db.projects).length,
    });
  } catch (err) {
    fail(res, 500, err.message);
  }
});

route('POST', '/api/system/clean-orphans', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const projDir = dirs.projects;
    if (!fs.existsSync(projDir)) return send(res, 200, { ok: true, freedGb: '0.00', removed: [] });
    let freed = 0;
    const removed = [];
    for (const d of fs.readdirSync(projDir)) {
      const full = path.join(projDir, d);
      if (!fs.statSync(full).isDirectory()) continue;
      if (!db.projects[d]) {
        function getDirSize(dir) {
          let s = 0;
          for (const f of fs.readdirSync(dir)) {
            const fp = path.join(dir, f);
            const st = fs.statSync(fp);
            if (st.isDirectory()) s += getDirSize(fp);
            else s += st.size;
          }
          return s;
        }
        const sz = getDirSize(full);
        fs.rmSync(full, { recursive: true, force: true });
        freed += sz;
        removed.push(d);
      }
    }
    send(res, 200, { ok: true, freedBytes: freed, freedGb: (freed / 1e9).toFixed(2), removed });
  } catch (err) {
    fail(res, 500, err.message);
  }
});

route('PUT', '/api/uploads', async (req, res, m, url) => {
  const name = (url.searchParams.get('name') || 'video.mp4').replace(/[^\w.\- ]/g, '_').slice(0, 120);
  if (!/\.(mp4|mov|mkv|webm|avi|m4v|mp3|wav|m4a)$/i.test(name)) return fail(res, 400, 'Unsupported file type');
  const id = uid();
  const dest = path.join(dirs.uploads, `${id}${path.extname(name).toLowerCase()}`);
  try {
    const size = await receiveFile(req, dest, MAX_UPLOAD);
    db.uploads[id] = { id, name, path: dest, size, userId: req.user?.id || 'admin' };
    save();
    send(res, 200, { uploadId: id, name, size });
  } catch (e) {
    fs.rmSync(dest, { force: true });
    fail(res, 400, e.message);
  }
});

route('GET', '/api/brand/logo', async (req, res) => {
  const logoFile = getUserLogoPath(req.user?.id);
  if (!logoFile || !fs.existsSync(logoFile)) return fail(res, 404, 'No logo uploaded');
  res.setHeader('Cache-Control', 'no-store');
  serveFile(req, res, logoFile);
});

route('PUT', '/api/brand/logo', async (req, res) => {
  const dest = saveUserLogoTarget(req.user?.id);
  try {
    await receiveFile(req, dest, 5 * 1024 * 1024);
    const stat = fs.statSync(dest);
    if (!stat.size) {
      fs.rmSync(dest, { force: true });
      return fail(res, 400, 'Empty image file');
    }
    const existingPrefs = getBrandPrefs(req.user?.id);
    const key = String(req.user?.id || 'admin').replace(/[^a-z0-9_-]/gi, '').slice(0, 48) || 'admin';
    const brandPrefs = db.brandPrefs?.[key]
      ? existingPrefs
      : setBrandPrefs(req.user?.id, { autoLogo: true });
    send(res, 200, {
      ok: true,
      logo: true,
      logoUrl: `/api/brand/logo?t=${Date.now()}`,
      brandPrefs,
    });
  } catch (e) {
    try { fs.rmSync(dest, { force: true }); } catch {}
    fail(res, 400, e.message);
  }
});

route('DELETE', '/api/brand/logo', async (req, res) => {
  const dest = saveUserLogoTarget(req.user?.id);
  try { fs.rmSync(dest, { force: true }); } catch {}
  const brandPrefs = setBrandPrefs(req.user?.id, { autoLogo: false });
  const stillHasLegacy = Boolean(getUserLogoPath(req.user?.id));
  send(res, 200, { ok: true, logo: stillHasLegacy, logoUrl: stillHasLegacy ? `/api/brand/logo?t=${Date.now()}` : null, brandPrefs });
});

route('POST', '/api/brand/prefs', async (req, res) => {
  const b = await readJSON(req);
  const brandPrefs = setBrandPrefs(req.user?.id, b || {});
  send(res, 200, { ok: true, brandPrefs });
});

route('POST', '/api/projects', async (req, res) => {
  const b = await readJSON(req);
  if (!b.rightsConfirmed) return fail(res, 400, 'Confirm that you have the rights to use this video');
  const o = b.options || {};
  const options = {
    count: Math.min(20, Math.max(1, Number(o.count) || 5)),
    minLen: Math.min(120, Math.max(8, Number(o.minLen) || 20)),
    maxLen: Math.min(180, Math.max(15, Number(o.maxLen) || 60)),
    prompt: String(o.prompt || '').slice(0, 300),
    aspect: SIZES[o.aspect] ? o.aspect : '9:16',
  };
  if (options.maxLen <= options.minLen) options.maxLen = options.minLen + 15;
  const id = uid();
  let source;
  if (b.youtubeUrl) {
    if (!youtubeEnabled()) return fail(res, 400, 'YouTube links are turned off on this server');
    try {
      source = { type: 'youtube', url: validateYouTubeUrl(b.youtubeUrl), name: 'YouTube video' };
    } catch (e) {
      return fail(res, 400, e.message);
    }
  } else if (b.uploadId && db.uploads[b.uploadId]) {
    const up = db.uploads[b.uploadId];
    if (up.userId && req.user?.role !== 'admin' && up.userId !== req.user?.id) {
      return fail(res, 403, 'Upload belongs to another user');
    }
    source = { type: 'upload', uploadId: b.uploadId, name: up.name };
  } else return fail(res, 400, 'Add a video file or a YouTube link');
  db.projects[id] = {
    id,
    userId: req.user?.id || 'admin',
    userRole: req.user?.role || 'user',
    ownerName: req.user?.name || 'Workspace',
    title: String(b.title || '').slice(0, 120),
    status: 'queued',
    stage: 'Waiting',
    progress: 0,
    source,
    options,
    createdAt: Date.now(),
  };
  save();
  analysisQueue(() => runAnalysis(id), id);
  send(res, 200, publicProject(db.projects[id]));
});

route('GET', '/api/projects', async (req, res) => {
  send(
    res,
    200,
    Object.values(db.projects)
      .filter((p) => canAccessProject(req.user, p))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((p) => ({ ...p, clipCount: Object.values(db.clips).filter((c) => c.projectId === p.id).length }))
  );
});

route('GET', '/api/projects/(\\w+)', async (req, res, m) => {
  const p = getOwnedProject(req, res, m[1]);
  if (!p) return;
  send(res, 200, publicProject(p));
});

route('PATCH', '/api/projects/(\\w+)', async (req, res, m) => {
  const p = getOwnedProject(req, res, m[1]);
  if (!p) return;
  const b = await readJSON(req);
  if (typeof b.title === 'string') {
    const trimmed = b.title.trim().slice(0, 160);
    p.title = trimmed || 'Untitled';
  }
  save();
  send(res, 200, publicProject(p));
});

route('DELETE', '/api/projects/(\\w+)', async (req, res, m) => {
  const p = getOwnedProject(req, res, m[1]);
  if (!p) return;
  for (const c of Object.values(db.clips)) {
    if (c.projectId !== p.id) continue;
    c.cancelled = true;
    delete db.clips[c.id];
  }
  delete db.projects[p.id];
  fs.rmSync(projectDir(p.id), { recursive: true, force: true });
  save();
  send(res, 200, { ok: true });
});

route('POST', '/api/projects/(\\w+)/apply-settings', async (req, res, m) => {
  const p = getOwnedProject(req, res, m[1]);
  if (!p) return;
  const b = await readJSON(req);
  if (!b.settings) return fail(res, 400, 'Settings required');
  sanitizeSettings(b.settings);
  let updatedCount = 0;
  for (const c of Object.values(db.clips)) {
    if (c.projectId === p.id) {
      c.settings = JSON.parse(JSON.stringify(b.settings));
      if (b.aspect) c.aspect = b.aspect;
      updatedCount++;
    }
  }
  save();
  send(res, 200, { ok: true, updatedCount });
});

function pruneProjectRawFiles(p) {
  const dir = projectDir(p.id);
  if (!fs.existsSync(dir)) return 0;
  let freed = 0;
  for (const f of fs.readdirSync(dir)) {
    if (f.startsWith('source.') || f.startsWith('audio_src.') || f === 'proxy.mp4' || f === 'audio.wav' || f.endsWith('.part') || f.endsWith('.ytdl')) {
      const fp = path.join(dir, f);
      try {
        const sz = fs.statSync(fp).size;
        fs.rmSync(fp, { force: true });
        freed += sz;
      } catch {}
    }
  }
  const workDir = path.join(dir, 'work');
  if (fs.existsSync(workDir)) {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
  p.rawPruned = true;
  save();
  return freed;
}

function pruneOldRawProjects() {
  const hours = Math.max(1, Number(process.env.RAW_RETENTION_HOURS || 24));
  const cutoff = Date.now() - hours * 3600 * 1000;
  let totalFreed = 0;
  for (const p of Object.values(db.projects || {})) {
    if (p.rawPruned || p.status !== 'ready' || (p.createdAt || 0) > cutoff) continue;
    const pClips = Object.values(db.clips || {}).filter((c) => c.projectId === p.id);
    const anyBusy = pClips.some((c) => c.status === 'rendering' || c.status === 'queued');
    const anyRendered = pClips.some((c) => c.outputFile);
    if (anyBusy || !anyRendered) continue;
    totalFreed += pruneProjectRawFiles(p);
  }
  if (totalFreed > 0) console.log(`[cleanup] Auto-pruned ${(totalFreed / 1e9).toFixed(2)} GB raw files (> ${hours}h old)`);
}

route('POST', '/api/projects/(\\w+)/render-all', async (req, res, m) => {
  const p = getOwnedProject(req, res, m[1]);
  if (!p) return;
  const clips = Object.values(db.clips).filter((c) => c.projectId === p.id && c.status !== 'done' && c.status !== 'rendering');
  if (!clips.length) return fail(res, 400, 'All clips in this project are already rendered or currently rendering');
  let queued = 0;
  for (const c of clips) {
    try {
      enqueueRender(c, req.user);
      queued++;
    } catch (err) {
      if (queued === 0) return fail(res, err.status || 400, err.message);
      break;
    }
  }
  send(res, 200, { ok: true, queuedCount: queued });
});

route('POST', '/api/projects/(\\w+)/prune-raw', async (req, res, m) => {
  const p = getOwnedProject(req, res, m[1]);
  if (!p) return;
  const dir = projectDir(p.id);
  if (!fs.existsSync(dir)) return fail(res, 404, 'Project directory not found');
  const freed = pruneProjectRawFiles(p);
  send(res, 200, { ok: true, freedBytes: freed, freedGb: (freed / 1e9).toFixed(2), project: p });
});

const getClip = (req, res, id) => {
  const c = db.clips[id];
  const p = c ? db.projects[c.projectId] : null;
  if (!c || !canAccessProject(req.user, p)) {
    fail(res, 404, 'Clip not found');
    return null;
  }
  return c;
};

route('GET', '/api/clips/(\\w+)/words', async (req, res, m) => {
  const c = getClip(req, res, m[1]);
  if (c) send(res, 200, { text: clipText(c) });
});

route('POST', '/api/clips/(\\w+)/share-token', async (req, res, m) => {
  const c = getClip(req, res, m[1]);
  if (!c) return;
  if (!c.outputFile) return fail(res, 400, 'Render this clip first before sending to phone');
  const file = path.join(projectDir(c.projectId), c.outputFile);
  if (!fs.existsSync(file)) return fail(res, 404, 'Rendered clip file not found');
  const token = signToken({
    s: c.id,
    p: c.projectId,
    f: c.outputFile,
    exp: Date.now() + 60 * 60 * 1000,
  });
  send(res, 200, {
    ok: true,
    sharePath: `/api/share/${encodeURIComponent(token)}`,
    expiresInSec: 3600,
  });
});

route('GET', '/api/share/([^/]+)', async (req, res, m) => {
  const payload = verifyToken(decodeURIComponent(m[1]));
  if (!payload?.s || !payload?.p || !payload?.f) {
    return fail(res, 403, 'Share link expired or invalid. Generate a new QR code from Cliphunt.');
  }
  const dir = projectDir(payload.p);
  const full = path.join(dir, path.basename(String(payload.f)));
  if (!within(dir, full) || !fs.existsSync(full)) {
    return fail(res, 404, 'Shared video file is no longer available');
  }
  const clipTitle = String(db.clips[payload.s]?.title || 'Cliphunt-Short')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .slice(0, 48) || 'Cliphunt-Short';
  res.setHeader('Content-Disposition', `attachment; filename="${clipTitle}.mp4"`);
  serveFile(req, res, full);
});

route('PATCH', '/api/clips/(\\w+)', async (req, res, m) => {
  const c = getClip(req, res, m[1]);
  if (!c) return;
  const b = await readJSON(req);
  const p = db.projects[c.projectId];
  try {
    if (b.segments) c.segments = validSegments(b.segments, p.duration);
    if (b.aspect) {
      if (!SIZES[b.aspect]) throw new Error('Unknown aspect ratio');
      c.aspect = b.aspect;
    }
    for (const k of ['title', 'hook', 'description']) if (typeof b[k] === 'string') c[k] = b[k].slice(0, 2000);
    if (Array.isArray(b.hashtags)) c.hashtags = b.hashtags.map((h) => String(h).replace(/[#\s]/g, '')).filter(Boolean).slice(0, 15);
    if (b.settings) sanitizeSettings(merge(c.settings, b.settings));
  } catch (e) {
    return fail(res, 400, e.message);
  }
  save();
  send(res, 200, publicClip(c));
});

function enqueueRender(c, user = null) {
  if (!c || c.cancelled) return;
  const proj = db.projects[c.projectId];
  const owner = user || (proj?.userId && proj.userId !== 'admin' ? { id: proj.userId, role: proj.userRole || 'user' } : { id: 'admin', role: 'admin' });
  const clipDur = c.segments.reduce((a, g) => a + Math.max(0, Number(g.end) - Number(g.start)), 0);
  const clipLabel = c.title || 'Short Clip';
  const projTitle = proj?.title || 'Project';
  const chargeRes = chargeCredits(owner, calcRenderCredits(clipDur), {
    reason: `Render: ${clipLabel} (${Math.round(clipDur)}s)`,
    refId: c.id,
    kind: 'render',
    durationSec: Math.round(clipDur),
    details: `${clipLabel} · 9:16 HD`,
    videoTitle: projTitle,
  });
  const chargedAmt = chargeRes.charged || 0;

  c.status = 'queued';
  c.progress = 0;
  c.error = null;
  save();
  renderQueue(async () => {
    if (!db.clips[c.id] || c.cancelled) {
      if (chargedAmt > 0) refundCredits(owner, chargedAmt, { reason: 'Refund: render cancelled', refId: c.id, kind: 'refund', durationSec: Math.round(clipDur), details: clipLabel, videoTitle: projTitle });
      return;
    }
    const ctrl = new AbortController();
    const renderTimer = setTimeout(() => ctrl.abort(new Error('Render timed out after 10 minutes')), 10 * 60 * 1000);
    registerTask(`render-${c.id}`, ctrl, { type: 'render', targetId: c.id, projectId: c.projectId });
    c.status = 'rendering';
    try {
      await renderClip(c.id, { signal: ctrl.signal });
    } catch (e) {
      if (chargedAmt > 0) refundCredits(owner, chargedAmt, { reason: 'Refund: render error/cancelled', refId: c.id, kind: 'refund', durationSec: Math.round(clipDur), details: clipLabel, videoTitle: projTitle });
      if (!db.clips[c.id] || c.cancelled || (ctrl.signal.aborted && !e.message?.includes('timed out'))) return;
      console.error('[render]', e.message);
      c.status = 'error';
      c.error = e.message.slice(-600);
      save();
    } finally {
      clearTimeout(renderTimer);
      unregisterTask(`render-${c.id}`);
    }
  }, c.id);
}

route('POST', '/api/clips/(\\w+)/render', async (req, res, m) => {
  const c = getClip(req, res, m[1]);
  if (!c) return;
  // Auto-uncancel if user explicitly requests render on a cancelled clip
  if (c.cancelled) {
    c.cancelled = false;
    c.status = 'pending';
    c.progress = 0;
    c.error = null;
    save();
  }
  if (c.status === 'rendering' || c.status === 'queued') return fail(res, 409, 'This clip is already rendering');
  try {
    enqueueRender(c, req.user);
  } catch (err) {
    return fail(res, err.status || 400, err.message);
  }
  send(res, 200, publicClip(c));
});

route('PUT', '/api/clips/(\\w+)/voice', async (req, res, m, url) => {
  const c = getClip(req, res, m[1]);
  if (!c) return;
  const kind = url.searchParams.get('kind') === 'face' ? 'face' : 'voice';
  const ext = ['webm', 'mp4', 'm4a', 'wav', 'mp3', 'ogg'].includes(url.searchParams.get('ext')) ? url.searchParams.get('ext') : 'webm';
  const dir = projectDir(c.projectId);
  const rel = `voice_${c.id}.${ext}`;
  try {
    await receiveFile(req, path.join(dir, rel), 500 * 1024 * 1024);
    const { probe } = await import('./ffmpeg.js');
    const info = await probe(path.join(dir, rel));
    if (!info.hasAudio) throw new Error('The recording has no audio');
    c.voice = { file: rel, kind, hasVideo: info.hasVideo && kind === 'face', duration: info.duration };
    save();
    send(res, 200, publicClip(c));
  } catch (e) {
    fs.rmSync(path.join(dir, rel), { force: true });
    fail(res, 400, e.message);
  }
});

route('DELETE', '/api/clips/(\\w+)/voice', async (req, res, m) => {
  const c = getClip(req, res, m[1]);
  if (!c) return;
  if (c.voice) fs.rmSync(path.join(projectDir(c.projectId), c.voice.file), { force: true });
  c.voice = null;
  save();
  send(res, 200, publicClip(c));
});

route('POST', '/api/clips/(\\w+)/tts', async (req, res, m) => {
  const c = getClip(req, res, m[1]);
  if (!c) return;
  const b = await readJSON(req);
  if (!b.text || !String(b.text).trim()) return fail(res, 400, 'Type the voice-over script first');
  const rel = `voice_${c.id}.mp3`;
  try {
    await speak(String(b.text), b.voice, path.join(projectDir(c.projectId), rel));
    c.voice = { file: rel, kind: 'voice', hasVideo: false, tts: true };
    save();
    send(res, 200, publicClip(c));
  } catch (e) {
    fail(res, 400, e.message);
  }
});

route('POST', '/api/clips/(\\w+)/describe', async (req, res, m) => {
  const c = getClip(req, res, m[1]);
  if (!c) return;
  const project = db.projects[c.projectId];
  const limits = tokenLimits();
  if (limits.project && (project.usage?.total || 0) >= limits.project) {
    return fail(res, 429, `This project has used its analysis limit of ${limits.project.toLocaleString()} tokens.`);
  }
  const ytCh = getYouTubeStatus(null, req.user)?.channel || null;
  const d = await describeClip(clipText(c), c.title, {
    channelTitle: ytCh?.title || '',
    channelHandle: ytCh?.customUrl || '',
  });
  c.description = d.description;
  c.hashtags = d.hashtags;
  if (d.usage) {
    c.usage = addUsage(c.usage || blankUsage(), d.usage);
    project.usage = addUsage(project.usage || blankUsage(), d.usage);
  }
  save();
  send(res, 200, publicClip(c));
});

route('POST', '/api/clips/(\\w+)/proofread', async (req, res, m) => {
  const c = getClip(req, res, m[1]);
  if (!c) return;
  const project = db.projects[c.projectId];
  const limits = tokenLimits();
  if (limits.project && (project.usage?.total || 0) >= limits.project) {
    return fail(res, 429, `This project has used its analysis limit of ${limits.project.toLocaleString()} tokens.`);
  }
  const b = await readJSON(req);
  try {
    const fixed = await proofreadCaption(b.text || clipText(c));
    if (fixed.usage) {
      c.usage = addUsage(c.usage || blankUsage(), fixed.usage);
      project.usage = addUsage(project.usage || blankUsage(), fixed.usage);
      save();
    }
    send(res, 200, { text: fixed.text, usage: c.usage, projectUsage: project.usage });
  } catch (e) {
    fail(res, 400, e.message);
  }
});

route('POST', '/api/projects/(\\w+)/proofread-captions', async (req, res, m) => {
  const p = getOwnedProject(req, res, m[1]);
  if (!p) return;
  const t = sourceTranscript(p.id);
  if (!t) return fail(res, 400, 'No transcript found for this project');
  if (!llmEnabled()) return fail(res, 400, 'AI proofreading requires an active LLM provider');

  const clips = Object.values(db.clips).filter((c) => c.projectId === p.id);
  if (!clips.length) return fail(res, 400, 'No clips found for this project');

  let fixedCount = 0;
  await Promise.all(
    clips.map(async (c) => {
      try {
        const rawWords = clipWords(t, c.segments);
        const rawText = rawWords.map((w) => w.w).join(' ').trim();
        const textToFix = (c.settings?.captions?.textOverride || rawText).trim();
        if (!textToFix) return;
        const fixed = await proofreadCaption(textToFix);
        if (fixed?.text) {
          c.settings.captions.textOverride = fixed.text;
          if (/[\u0900-\u097F]/.test(fixed.text)) {
            c.settings.captions.font = 'Nirmala UI';
          }
          if (fixed.usage) {
            c.usage = addUsage(c.usage || blankUsage(), fixed.usage);
            p.usage = addUsage(p.usage || blankUsage(), fixed.usage);
          }
          fixedCount++;
        }
      } catch (err) {
        console.warn(`[captions] Proofread failed for clip ${c.id}:`, err.message);
      }
    })
  );
  save();
  send(res, 200, { ok: true, fixedCount, project: publicProject(p) });
});

function userTasks(user) {
  const tasks = listTasks();
  if (!user || user.role === 'admin') return tasks;
  return tasks.filter((t) => {
    const pid = t.projectId || (t.type === 'analysis' ? t.targetId : db.clips[t.targetId]?.projectId);
    return pid && canAccessProject(user, db.projects[pid]);
  });
}

// ---------- background tasks management ----------
route('GET', '/api/tasks', async (req, res) => {
  send(res, 200, { tasks: userTasks(req.user) });
});

route('POST', '/api/tasks/([\\w-]+)/cancel', async (req, res, m) => {
  const visible = userTasks(req.user);
  if (req.user?.role !== 'admin' && !visible.some((t) => t.id === m[1])) {
    return fail(res, 404, 'Task not found');
  }
  const ok = cancelTask(m[1]);
  send(res, 200, { ok, tasks: userTasks(req.user) });
});

route('POST', '/api/tasks/cancel-all', async (req, res) => {
  let count = 0;
  if (req.user?.role === 'admin') {
    count = cancelAllTasks();
  } else {
    for (const t of userTasks(req.user)) {
      if (cancelTask(t.id)) count++;
    }
  }
  send(res, 200, { ok: true, cancelledCount: count, tasks: userTasks(req.user) });
});

route('POST', '/api/clips/(\\w+)/cancel', async (req, res, m) => {
  const c = getClip(req, res, m[1]);
  if (!c) return;
  cancelTask(`render-${m[1]}`);
  send(res, 200, { ok: true, clip: publicClip(c) });
});

route('POST', '/api/projects/(\\w+)/cancel', async (req, res, m) => {
  const p = getOwnedProject(req, res, m[1]);
  if (!p) return;
  cancelTask(`analysis-${m[1]}`);
  send(res, 200, { ok: true, project: publicProject(p) });
});

route('POST', '/api/projects/(\\w+)/retry', async (req, res, m) => {
  const p = getOwnedProject(req, res, m[1]);
  if (!p) return;
  cancelTask(`analysis-${p.id}`);
  p.cancelled = false;
  p.error = null;
  p.status = 'queued';
  p.stage = 'Waiting';
  p.progress = 0;
  save();
  analysisQueue(() => runAnalysis(p.id), p.id);
  send(res, 200, { ok: true, project: publicProject(p) });
});

route('GET', '/api/youtube/status', async (req, res) => {
  send(res, 200, getYouTubeStatus(null, req.user));
});

route('POST', '/api/youtube/credentials', async (req, res) => {
  if (req.user && req.user.role !== 'admin') {
    return fail(res, 403, 'Only workspace admin can update global Google OAuth credentials');
  }
  const cur = getYouTubeCredentials();
  if (cur.envManaged && process.env.YOUTUBE_CLIENT_ID && process.env.YOUTUBE_CLIENT_SECRET) {
    return fail(res, 400, 'OAuth credentials are managed by server environment (.env) and already ready.');
  }
  const b = await readJSON(req);
  saveYouTubeCredentials({
    clientId: b.clientId,
    clientSecret: b.clientSecret,
    redirectUri: b.redirectUri,
  });
  send(res, 200, getYouTubeStatus(null, req.user));
});

route('GET', '/api/youtube/auth-url', async (req, res, m, url) => {
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
    const redirect = url.searchParams.get('redirectUri');
    const authData = getYouTubeAuthUrl(host, redirect, req.user);
    send(res, 200, authData);
  } catch (err) {
    fail(res, 400, err.message);
  }
});

route('GET', '/api/youtube/callback', async (req, res, m, url) => {
  const code = url.searchParams.get('code');
  const err = url.searchParams.get('error');
  const oauthState = url.searchParams.get('state');
  const oauthPayload = verifyYouTubeOAuthState(oauthState);
  if (!oauthPayload) {
    res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', ...SEC_HEADERS });
    return res.end('<h2>Invalid or expired OAuth state</h2><p>Please restart Google connection from Cliphunt.</p><p><a href="/">Back to Cliphunt</a></p>');
  }
  if (err) {
    res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', ...SEC_HEADERS });
    return res.end(`<h2>Google authorization failed</h2><p>${escapeHtml(err)}</p><p><a href="/">Back to Cliphunt</a></p>`);
  }
  if (!code) {
    res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', ...SEC_HEADERS });
    return res.end('<h2>Missing code parameter</h2><p><a href="/">Back to Cliphunt</a></p>');
  }
  try {
    // Use redirectUri from OAuth state to ensure it matches the authorization request
    const redirectUri = oauthPayload.redirectUri || `${(req.headers['x-forwarded-proto'] || 'http')}://${req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`}/api/youtube/callback`;

    if (oauthPayload.mode === 'google_login') {
      const { user, channel } = await exchangeGoogleLoginCode(code, redirectUri);
      const cookie = createSessionCookie(req, user);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': cookie, ...SEC_HEADERS });
      return res.end(`<!doctype html><html><body style="font-family:sans-serif;padding:30px;text-align:center"><h2>Signed in as ${escapeHtml(user.name)}</h2><p>${channel ? `YouTube channel "${escapeHtml(channel.title)}" connected!` : 'Workspace ready.'}</p><script>if (window.opener) { window.opener.postMessage({ type: 'google-login-success', user: ${JSON.stringify(user)} }, '*'); window.close(); } else { window.location.href = '/?google=connected'; }</script></body></html>`);
    }

    await exchangeYouTubeCode(code, redirectUri, { ownerUserId: oauthPayload.userId || req.user?.id || 'admin' });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...SEC_HEADERS });
    res.end(`<!doctype html><html><body style="font-family:sans-serif;padding:30px;text-align:center"><h2>YouTube Connected!</h2><p>Your channel is now linked to Cliphunt.</p><script>if (window.opener) { window.opener.postMessage({ type: 'youtube-connected' }, '*'); window.close(); } else { window.location.href = '/?youtube=connected'; }</script></body></html>`);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/html; charset=utf-8', ...SEC_HEADERS });
    res.end(`<h2>Connection error</h2><p>${escapeHtml(e.message)}</p><p><a href="/">Back to Cliphunt</a></p>`);
  }
});

route('POST', '/api/youtube/switch', async (req, res) => {
  try {
    const b = await readJSON(req);
    const st = switchYouTubeChannel(b.channelId, req.user);
    send(res, 200, st);
  } catch (err) {
    fail(res, 400, err.message);
  }
});

route('POST', '/api/youtube/disconnect', async (req, res) => {
  const b = await readJSON(req).catch(() => ({}));
  disconnectYouTube(b?.channelId || null, req.user);
  send(res, 200, getYouTubeStatus(null, req.user));
});

route('GET', '/api/youtube/cookies', async (req, res) => {
  send(res, 200, getYouTubeCookiesInfo(req.user));
});

route('POST', '/api/youtube/cookies', async (req, res) => {
  try {
    const b = await readJSON(req);
    const text = b.cookies || b.content || '';
    const info = saveYouTubeCookies(text, req.user, { scope: b.scope || 'auto' });
    send(res, 200, { ok: true, ...info });
  } catch (err) {
    fail(res, 400, err.message);
  }
});

route('DELETE', '/api/youtube/cookies', async (req, res, m, url) => {
  const scope = url.searchParams.get('scope') || 'auto';
  const info = deleteYouTubeCookies(req.user, { scope });
  send(res, 200, { ok: true, ...info });
});

route('POST', '/api/youtube/cookies/test', async (req, res) => {
  try {
    const resTest = await testYouTubeCookies(req.user);
    send(res, 200, { ok: true, message: `Verified! YouTube accepted session (Sample: "${resTest.title}").` });
  } catch (err) {
    fail(res, 400, err.message);
  }
});

route('POST', '/api/clips/(\\w+)/youtube', async (req, res, m) => {
  const c = getClip(req, res, m[1]);
  if (!c) return;
  if (!c.outputFile) {
    return fail(res, 400, 'Render the clip first before uploading to YouTube');
  }
  if (c.youtube?.status === 'uploading') {
    return fail(res, 409, 'This clip is currently being uploaded');
  }

  const b = await readJSON(req);
  const filePath = path.join(projectDir(c.projectId), c.outputFile);
  if (!fs.existsSync(filePath)) {
    return fail(res, 404, 'Rendered video file not found on disk');
  }

  c.youtube = {
    status: 'uploading',
    progress: 0,
    publishAt: b.publishAt || null,
    privacyStatus: b.privacyStatus || (b.publishAt ? 'private' : 'public'),
    channelId: b.channelId || null,
    error: null,
  };
  save();

  const thumbFile = c.coverThumb || c.renderedThumb;
  const thumbnailPath = (b.autoThumbnail !== false && thumbFile) ? path.join(projectDir(c.projectId), thumbFile) : null;

  // Asynchronous background upload
  uploadShortToYouTube({
    filePath,
    thumbnailPath,
    title: b.title || c.title,
    description: b.description || c.description,
    hashtags: Array.isArray(b.hashtags) ? b.hashtags : c.hashtags || [],
    publishAt: b.publishAt || null,
    privacyStatus: b.privacyStatus || 'public',
    channelId: b.channelId || null,
    user: req.user,
    onProgress: (pct) => {
      if (c.youtube && c.youtube.status === 'uploading') {
        c.youtube.progress = pct;
        save();
      }
    },
  }).then((result) => {
    c.youtube = {
      status: 'uploaded',
      progress: 100,
      videoId: result.id,
      videoUrl: result.videoUrl,
      publishAt: result.publishAt,
      privacyStatus: result.privacyStatus,
      channelId: result.channelId || null,
      channelTitle: result.channelTitle || null,
      uploadedAt: Date.now(),
      error: null,
    };
    save();
  }).catch((err) => {
    console.error('[youtube upload]', err);
    c.youtube = {
      status: 'error',
      progress: 0,
      error: err.message.slice(-600),
      uploadedAt: null,
    };
    save();
  });

  send(res, 200, publicClip(c));
});

// ---------- autopilot & scheduler ----------
route('GET', '/api/autopilot/status', async (req, res) => {
  const telegram = {
    configured: Boolean(getTelegramToken()),
    active: isBotActive(),
    allowedChatId: getAllowedChatId(),
  };
  const upcomingSlots = getNextPeakSlots({ count: 6, minBufferHours: 1, startDayOffset: 0, region: 'in', mode: 'prime' });
  const scheduled = listScheduledShorts();
  const historyStats = getHistoryStats();
  send(res, 200, {
    telegram,
    upcomingSlots,
    scheduled,
    historyStats,
  });
});

route('GET', '/api/projects/(\\w+)/batch-slots', async (req, res, m, url) => {
  const p = getOwnedProject(req, res, m[1]);
  if (!p) return;
  const startDayOffset = Math.max(0, parseInt(url.searchParams.get('startDay') ?? '0', 10));
  const region = url.searchParams.get('region') === 'us' ? 'us' : 'in';
  const channelId = url.searchParams.get('channelId') || null;
  const isScheduled = (c) => c.youtube?.status === 'uploaded' || c.youtube?.status === 'uploading';
  const clips = Object.values(db.clips)
    .filter((c) => c.projectId === p.id && c.outputFile && !isScheduled(c))
    .sort((a, b) => (b.score || 0) - (a.score || 0));
  const count = clips.length;
  const slots = count > 0
    ? getNextPeakSlots({ count, minBufferHours: 1, startDayOffset, region, mode: 'prime', channelId })
    : [];
  const items = clips.map((c, i) => ({
    clip: { id: c.id, title: c.title, score: c.score, outputFile: c.outputFile, duration: c.segments.reduce((a, g) => a + g.end - g.start, 0) },
    slot: slots[i] || null,
  }));
  const skippedCount = Object.values(db.clips).filter((c) => c.projectId === p.id && c.outputFile && isScheduled(c)).length;
  send(res, 200, { ok: true, project: { id: p.id, title: p.title }, items, totalClips: clips.length, skippedCount, region, mode: 'prime' });
});

route('POST', '/api/projects/(\\w+)/batch-schedule', async (req, res, m) => {
  const p = getOwnedProject(req, res, m[1]);
  if (!p) return;
  const b = await readJSON(req);
  const startDayOffset = Math.max(0, parseInt(b.startDay ?? b.startDayOffset ?? '0', 10));
  const region = b.region === 'us' ? 'us' : 'in';
  const isScheduled = (c) => c.youtube?.status === 'uploaded' || c.youtube?.status === 'uploading';
  const clips = Object.values(db.clips)
    .filter((c) => c.projectId === p.id && c.outputFile && !isScheduled(c))
    .sort((a, b) => (b.score || 0) - (a.score || 0));
  if (!clips.length) return fail(res, 400, 'No unscheduled rendered clips remaining. All rendered clips are already scheduled or uploaded.');

  const slots = getNextPeakSlots({ count: clips.length, minBufferHours: 1, startDayOffset, region, mode: 'prime', channelId: b.channelId || null });
  const results = [];

  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    const s = slots[i];
    if (!s) continue;
    const filePath = path.join(projectDir(c.projectId), c.outputFile);
    if (!fs.existsSync(filePath)) continue;
    const thumbFile = c.coverThumb || c.renderedThumb;
    const thumbnailPath = (b.autoThumbnail !== false && thumbFile) ? path.join(projectDir(c.projectId), thumbFile) : null;

    c.youtube = {
      status: 'uploading',
      progress: 0,
      publishAt: s.utcIso,
      privacyStatus: 'private',
      channelId: b.channelId || null,
      error: null,
    };
    save();

    uploadShortToYouTube({
      filePath,
      thumbnailPath,
      title: c.title ? (c.title.includes('#Shorts') ? c.title : `${c.title} #Shorts`) : 'Short Clip #Shorts',
      description: c.description || c.title || '',
      hashtags: (Array.isArray(c.hashtags) && c.hashtags.length) ? c.hashtags : ['shorts'],
      publishAt: s.utcIso,
      privacyStatus: 'private',
      channelId: b.channelId || null,
    user: req.user,
      onProgress: (pct) => {
        if (c.youtube && c.youtube.status === 'uploading') {
          c.youtube.progress = pct;
          save();
        }
      },
    }).then((result) => {
      c.youtube = {
        status: 'uploaded',
        progress: 100,
        videoId: result.id,
        videoUrl: result.videoUrl || result.url,
        publishAt: s.utcIso,
        privacyStatus: 'private',
        channelId: result.channelId || null,
        channelTitle: result.channelTitle || null,
        error: null,
        uploadedAt: Date.now(),
      };
      save();
    }).catch((err) => {
      c.youtube = {
        status: 'error',
        progress: 0,
        publishAt: s.utcIso,
        error: err.message,
        uploadedAt: null,
      };
      save();
    });

    results.push({
      clipId: c.id,
      title: c.title,
      score: c.score,
      publishAt: s.utcIso,
      usLabel: s.usLabel,
      istLabel: s.istLabel,
    });
  }

  send(res, 200, { ok: true, scheduledCount: results.length, scheduled: results });
});

route('GET', '/api/autopilot/history', async (req, res) => {
  send(res, 200, getHistoryStats());
});

route('POST', '/api/autopilot/run', async (req, res) => {
  const b = await readJSON(req);
  if (!b.url) return fail(res, 400, 'YouTube URL is required');
  try {
    validateYouTubeUrl(b.url);
  } catch (e) {
    return fail(res, 400, e.message);
  }

  // Trigger in background
  runAutoPipeline(b.url, {
    minScore: Number(b.minScore) || 85,
    maxClips: Number(b.maxClips) || 6,
  }).catch((err) => console.error('[autopilot error]', err));

  send(res, 200, {
    ok: true,
    message: 'Autopilot run initiated. Video is being downloaded and analyzed.',
  });
});

route('GET', '/api/schedule', async (req, res, m, url) => {
  const sp = url ? url.searchParams : new URL(req.url, 'http://localhost').searchParams;
  const region = sp.get('region') === 'us' ? 'us' : 'in';
  const mode = sp.get('mode') === 'hourly' ? 'hourly' : 'prime';
  const startDayOffset = Math.max(0, parseInt(sp.get('startDay') ?? '0', 10));
  const count = Math.min(24, Math.max(1, parseInt(sp.get('count') || '6', 10)));
  const intervalHours = Math.max(1, parseInt(sp.get('interval') || '1', 10));
  send(res, 200, {
    region,
    mode,
    scheduled: listScheduledShorts(),
    nextSlots: getNextPeakSlots({ count, minBufferHours: 1, startDayOffset, region, mode, intervalHours }),
  });
});

// ---------- telegram bot config ----------
route('GET', '/api/telegram/status', async (req, res) => {
  send(res, 200, {
    configured: Boolean(getTelegramToken()),
    active: isBotActive(),
    allowedChatId: getAllowedChatId(),
  });
});

route('POST', '/api/telegram/config', async (req, res) => {
  const b = await readJSON(req);
  const token = (b.botToken || '').trim();
  const cfg = loadTelegramConfig();
  if (token) cfg.botToken = token;
  if (b.allowedChatId !== undefined) cfg.allowedChatId = b.allowedChatId ? String(b.allowedChatId).trim() : null;
  saveTelegramConfig(cfg);

  if (token) {
    stopTelegramBot();
    startTelegramBot();
  } else {
    stopTelegramBot();
  }

  send(res, 200, {
    ok: true,
    configured: Boolean(getTelegramToken()),
    active: isBotActive(),
    allowedChatId: getAllowedChatId(),
  });
});

route('POST', '/api/telegram/test', async (req, res) => {
  const b = await readJSON(req);
  const token = (b.botToken || getTelegramToken() || '').trim();
  if (!token) return fail(res, 400, 'No Telegram Bot Token provided');
  try {
    const me = await testTelegramToken(token);
    send(res, 200, { ok: true, bot: me });
  } catch (e) {
    fail(res, 400, e.message);
  }
});

route('GET', '/api/library', async (req, res) => {
  const userProjects = Object.values(db.projects || {}).filter((p) => canAccessProject(req.user, p));
  const projMap = new Map(userProjects.map((p) => [p.id, p]));
  const items = Object.values(db.clips || {})
    .filter((c) => projMap.has(c.projectId))
    .map((c) => {
      const p = projMap.get(c.projectId);
      return { ...publicClip(c), projectTitle: p?.title || 'Untitled Project', createdAt: p?.createdAt || 0 };
    })
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  send(res, 200, { ok: true, items });
});

// ---------- admin RBAC panel ----------
route('GET', '/api/admin/overview', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const users = listAllUsers();
  const billing = adminBillingOverview();
  const projects = Object.values(db.projects || {});
  const clips = Object.values(db.clips || {});
  const enrichedUsers = users.map((u) => {
    const w = billing.wallets[u.id] || {};
    const now = Date.now();
    const uProjs = projects.filter((p) => p.userId === u.id);
    const uClips = clips.filter((c) => uProjs.some((p) => p.id === c.projectId));
    return {
      ...u,
      balance: Number((w.balance ?? 0).toFixed(2)),
      planId: w.planId || null,
      planName: w.planExpiresAt > now ? (w.planName || w.planId) : (w.planId ? `${w.planName} (Expired)` : 'Free Preview'),
      planActive: Boolean(w.planExpiresAt && w.planExpiresAt > now),
      planExpiresAt: w.planExpiresAt || 0,
      projectCount: uProjs.length,
      clipCount: uClips.length,
    };
  });
  const fbList = listAllFeedback();
  send(res, 200, {
    ok: true,
    users: enrichedUsers,
    stats: {
      totalUsers: enrichedUsers.filter((u) => u.role === 'user').length,
      activeUsers: enrichedUsers.filter((u) => u.role === 'user' && u.active !== false).length,
      totalAdmins: enrichedUsers.filter((u) => u.role === 'admin').length + 1,
      totalProjects: projects.length,
      totalClips: clips.length,
      totalRevenueInr: billing.totalRevenueInr,
      totalOrdersPaid: billing.totalOrdersPaid,
      totalCreditsIssued: billing.totalCreditsIssued,
      totalFeedback: fbList.length,
      newFeedback: fbList.filter((f) => f.status === 'new').length,
    },
    catalog: billing.catalog,
    recentOrders: billing.recentOrders,
    feedback: fbList.slice(0, 100),
  });
});

route('GET', '/api/admin/library', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const users = new Map(listAllUsers().map((u) => [u.id, u]));
  const clips = Object.values(db.clips || {});
  const items = Object.values(db.projects || {})
    .map((p) => {
      const pClips = clips.filter((c) => c.projectId === p.id);
      const owner = p.userId ? users.get(p.userId) : null;
      return {
        id: p.id,
        title: p.title || 'Untitled Project',
        status: p.status,
        createdAt: p.createdAt || 0,
        ownerName: owner?.name || (p.userId === 'admin' || !p.userId ? 'Root Admin' : p.userId),
        ownerEmail: owner?.email || '',
        clipCount: pClips.length,
        readyCount: pClips.filter((c) => c.status === 'ready').length,
      };
    })
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  send(res, 200, { ok: true, items });
});

route('GET', '/api/admin/library/([\\w-]+)', async (req, res, m) => {
  if (!requireAdmin(req, res)) return;
  const p = db.projects[m[1]];
  if (!p) return fail(res, 404, 'Project not found');
  const clips = Object.values(db.clips || {})
    .filter((c) => c.projectId === p.id)
    .map(publicClip);
  send(res, 200, { ok: true, project: { id: p.id, title: p.title || 'Untitled Project' }, clips });
});

route('POST', '/api/admin/admins', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = await readJSON(req);
  try {
    const admin = createAdminUser({ name: b.name, email: b.email, password: b.password });
    send(res, 201, { ok: true, admin });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('POST', '/api/admin/users/([\\w-]+)/credits', async (req, res, m) => {
  if (!requireAdmin(req, res)) return;
  const b = await readJSON(req);
  try {
    const wallet = adminAdjustCredits(m[1], b.delta, b.reason, b.grantPlanDays);
    send(res, 200, { ok: true, wallet });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('PATCH', '/api/admin/users/([\\w-]+)/status', async (req, res, m) => {
  if (!requireAdmin(req, res)) return;
  const b = await readJSON(req);
  try {
    const user = setUserActiveStatus(m[1], Boolean(b.active), req.user);
    send(res, 200, { ok: true, user });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('DELETE', '/api/admin/users/([\\w-]+)', async (req, res, m) => {
  if (!requireAdmin(req, res)) return;
  const targetId = m[1];
  try {
    const resDel = deleteUserAccount(targetId, req.user);
    for (const p of Object.values(db.projects || {})) {
      if (p.userId !== targetId) continue;
      for (const c of Object.values(db.clips || {})) {
        if (c.projectId === p.id) {
          c.cancelled = true;
          delete db.clips[c.id];
        }
      }
      delete db.projects[p.id];
      try { fs.rmSync(projectDir(p.id), { recursive: true, force: true }); } catch {}
    }
    deleteWallet(targetId);
    save();
    send(res, 200, { ok: true, ...resDel });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('POST', '/api/admin/plans', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = await readJSON(req);
  try {
    const plan = adminUpsertPlan(b);
    send(res, 200, { ok: true, plan });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('DELETE', '/api/admin/plans/([\\w-]+)', async (req, res, m) => {
  if (!requireAdmin(req, res)) return;
  try {
    send(res, 200, { ok: true, ...adminDeletePlan(m[1]) });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('POST', '/api/admin/coupons', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = await readJSON(req);
  try {
    const coupon = adminUpsertCoupon(b);
    send(res, 200, { ok: true, coupon });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('DELETE', '/api/admin/coupons/([A-Za-z0-9_-]+)', async (req, res, m) => {
  if (!requireAdmin(req, res)) return;
  try {
    send(res, 200, { ok: true, ...adminDeleteCoupon(m[1]) });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('GET', '/api/referral/status', async (req, res) => {
  if (!req.user) return fail(res, 401, 'Sign in required');
  const code = ensureUserReferralCode(req.user.id);
  const all = listAllUsers();
  const referredCount = all.filter((u) => u.referredBy === req.user.id).length;
  const w = getWalletSummary(req.user);
  send(res, 200, {
    ok: true,
    referralCode: code,
    referredCount,
    referralCreditsEarned: w.referralCreditsEarned || 0,
  });
});

// ---------- feedback & suggestions ----------
route('POST', '/api/feedback', async (req, res) => {
  const b = await readJSON(req);
  try {
    const user = req.user || {
      id: null,
      name: String(b.name || 'Guest').trim().slice(0, 80) || 'Guest',
      email: String(b.email || '').trim().slice(0, 120),
    };
    const item = createFeedback({
      user,
      category: b.category,
      rating: b.rating,
      subject: b.subject,
      message: b.message,
      page: b.page,
    });
    send(res, 201, { ok: true, item });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('GET', '/api/feedback/mine', async (req, res) => {
  if (!req.user) return fail(res, 401, 'Sign in required');
  send(res, 200, { ok: true, items: listUserFeedback(req.user.id) });
});

route('GET', '/api/admin/feedback', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  send(res, 200, { ok: true, items: listAllFeedback() });
});

route('PATCH', '/api/admin/feedback/([\\w-]+)', async (req, res, m) => {
  if (!requireAdmin(req, res)) return;
  const b = await readJSON(req);
  try {
    const item = updateFeedback(m[1], { status: b.status, adminNote: b.adminNote });
    send(res, 200, { ok: true, item });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

route('DELETE', '/api/admin/feedback/([\\w-]+)', async (req, res, m) => {
  if (!requireAdmin(req, res)) return;
  try {
    const removed = deleteFeedback(m[1]);
    send(res, 200, { ok: true, deletedId: removed.id });
  } catch (err) {
    fail(res, err.status || 400, err.message);
  }
});

// ---------- dispatcher ----------
const PUBLIC_API_PATHS = new Set([
  '/api/health',
  '/api/public/catalog',
  '/api/feedback',
  '/api/auth/status',
  '/api/auth/google',
  '/api/auth/google/callback',
  '/api/auth/register',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/admin/login',
  '/api/youtube/callback',
  '/api/billing/webhook',
]);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    req.user = getRequestUser(req);
    const isProtectedPath =
      (url.pathname.startsWith('/api/') && !PUBLIC_API_PATHS.has(url.pathname) && !url.pathname.startsWith('/api/share/')) ||
      url.pathname.startsWith('/media/') ||
      url.pathname.startsWith('/music/');

    if (isProtectedPath && !req.user) {
      return fail(res, 401, 'Authentication required');
    }

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (m) return await r.handler(req, res, m, url);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/media/')) {
      const [, , pid, ...rest] = url.pathname.split('/');
      const file = path.resolve(projectDir(pid), decodeURIComponent(rest.join('/')));
      if (!(canAccessProject(req.user, db.projects[pid]) || req.user?.role === 'admin') || !within(projectDir(pid), file)) return fail(res, 404, 'Not found');
      return serveFile(req, res, file);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/music/')) {
      const file = path.resolve(dirs.music, decodeURIComponent(url.pathname.slice(7)));
      return within(dirs.music, file) ? serveFile(req, res, file) : fail(res, 404, 'Not found');
    }
    if (req.method === 'GET') {
      const spaRoutes = new Set(['/', '/usage', '/studio/usage', '/library', '/posts', '/feedback', '/help', '/admin']);
      const rel = spaRoutes.has(url.pathname) ? 'index.html' : url.pathname.slice(1);
      const file = path.resolve(PUBLIC, rel);
      if (within(PUBLIC, file)) return serveFile(req, res, file);
    }
    fail(res, 404, 'Not found');
  } catch (e) {
    console.error('[http]', e);
    if (!res.headersSent) fail(res, 500, e.message);
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

function shutdown(sig) {
  console.log(`\n[server] Received ${sig}, shutting down gracefully...`);
  try { stopTelegramBot(); } catch {}
  try { saveNow(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

const HOST = process.env.HOST || undefined;
server.listen(PORT, HOST, () => {
  console.log(`Cliphunt running at http://${HOST || 'localhost'}:${PORT} | Auth: ${isAuthEnabled() ? 'LOCKED' : 'open'}`);
  const ai = llmEnabled() ? llmProvider() : 'heuristic';
  console.log(`Transcription: ${transcribeProvider()} | AI highlights: ${ai} | TTS: ${ttsEnabled() ? 'on' : 'off'}`);
  if (ai === 'ollama') console.log(`Ollama: ${process.env.OLLAMA_HOST || 'http://127.0.0.1:11434'} model ${process.env.OLLAMA_MODEL || 'llama3.2:3b'} (heuristic is used if it is not running)`);
  if (ai === 'gemini') console.log(`Gemini: ${process.env.GEMINI_MODEL || 'gemini-3.8-flash'}`);
  if (ai === 'openrouter') console.log(`OpenRouter: ${process.env.OPENROUTER_MODEL || 'anthropic/claude-sonnet-4.5'}`);
  ensureMusic();
  seedDefaultAdmin();
  startTelegramBot();
  setInterval(pruneOldRawProjects, 3600000).unref();
  for (const id of resumeProjectIds) analysisQueue(() => runAnalysis(id), id);
  for (const id of resumeRenderIds) if (db.clips[id]) enqueueRender(db.clips[id]);
});
