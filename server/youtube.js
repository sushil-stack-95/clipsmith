import fs from 'node:fs';
import path from 'node:path';
import { exec } from './ffmpeg.js';

const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);

export const youtubeEnabled = () => process.env.ENABLE_YOUTUBE !== '0';

export function validateYouTubeUrl(u) {
  let url;
  try {
    url = new URL(u);
  } catch {
    throw new Error('That does not look like a valid link');
  }
  if (!['http:', 'https:'].includes(url.protocol) || !HOSTS.has(url.hostname)) {
    throw new Error('Only YouTube links are supported');
  }
  return url.toString();
}

function baseDataDir() {
  const d = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  return path.isAbsolute(d) ? d : path.join(process.cwd(), d);
}

function isAdminUser(user = null) {
  return !user || user.role === 'admin' || user.id === 'admin';
}

function userCookieFile(user = null) {
  if (!user?.id || user.id === 'admin') return null;
  const safeId = String(user.id).replace(/[^a-zA-Z0-9_-]/g, '');
  return safeId ? path.join(baseDataDir(), `cookies_${safeId}.txt`) : null;
}

function globalWritableCookieFile() {
  const configured = process.env.YOUTUBE_COOKIES_FILE;
  if (configured && configured !== 'cookies.txt') {
    return path.isAbsolute(configured) ? configured : path.join(process.cwd(), configured);
  }
  return path.join(baseDataDir(), 'cookies.txt');
}

function ensureEnvCookiesMaterialized() {
  const b64 = (process.env.YOUTUBE_COOKIES_B64 || '').trim();
  if (!b64) return null;
  const target = globalWritableCookieFile();
  if (!fs.existsSync(target)) {
    try {
      const decoded = Buffer.from(b64, 'base64').toString('utf8').replace(/\r\n/g, '\n').trim();
      if (decoded) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, decoded + '\n', { encoding: 'utf8', mode: 0o600 });
      }
    } catch (err) {
      console.warn('[youtube] Failed to materialize YOUTUBE_COOKIES_B64:', err.message);
    }
  }
  return fs.existsSync(target) ? target : null;
}

function sharedCookieFilePath() {
  const dataDefault = path.join(baseDataDir(), 'cookies.txt');
  if (fs.existsSync(dataDefault)) return dataDefault;
  const configured = process.env.YOUTUBE_COOKIES_FILE;
  if (configured) {
    const abs = path.isAbsolute(configured) ? configured : path.join(process.cwd(), configured);
    if (fs.existsSync(abs)) return abs;
  }
  const defaultFile = path.join(process.cwd(), 'cookies.txt');
  if (fs.existsSync(defaultFile)) return defaultFile;
  return ensureEnvCookiesMaterialized();
}

export function getYouTubeCookiePath(user = null) {
  const perUser = userCookieFile(user);
  if (perUser && fs.existsSync(perUser)) return perUser;
  return sharedCookieFilePath();
}

export function hasYouTubeCookies(user = null) {
  return Boolean(getYouTubeCookiePath(user)) || Boolean(process.env.YOUTUBE_COOKIES_BROWSER);
}

export function getYouTubeCookiesInfo(user = null) {
  const admin = isAdminUser(user);
  const proxyActive = Boolean((process.env.YOUTUBE_PROXY || '').trim());
  const sharedPath = sharedCookieFilePath();
  const perUserPath = userCookieFile(user);
  const personalExists = Boolean(perUserPath && fs.existsSync(perUserPath));
  const sharedExists = Boolean(sharedPath && fs.existsSync(sharedPath));
  const p = personalExists ? perUserPath : (sharedExists ? sharedPath : null);
  if (!p) {
    return {
      active: false,
      sharedActive: false,
      personalActive: false,
      proxyActive,
      isAdmin: admin,
      size: 0,
      mtime: null,
      path: null,
      scope: null,
    };
  }
  const stat = fs.statSync(p);
  const scope = personalExists ? 'personal' : 'shared';
  return {
    active: true,
    sharedActive: sharedExists,
    personalActive: personalExists,
    proxyActive,
    isAdmin: admin,
    size: stat.size,
    mtime: stat.mtime.toISOString(),
    path: path.basename(p),
    scope,
  };
}

function normalizeCookiesContent(rawContent) {
  const trimmed = String(rawContent || '').replace(/\r\n/g, '\n').trim();
  if (!trimmed) throw new Error('Cookies content cannot be empty');

  // Accept JSON array exports (e.g. Cookie-Editor / EditThisCookie) and convert to Netscape format
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }
    const items = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.cookies) ? parsed.cookies : null);
    if (items) {
      const lines = ['# Netscape HTTP Cookie File'];
      for (const c of items) {
        if (!c?.domain || !c?.name) continue;
        const domain = String(c.domain);
        const includeSub = domain.startsWith('.') ? 'TRUE' : 'FALSE';
        const cPath = String(c.path || '/');
        const secure = c.secure ? 'TRUE' : 'FALSE';
        const exp = Number.isFinite(Number(c.expirationDate)) ? Math.floor(Number(c.expirationDate)) : 0;
        const val = String(c.value ?? '');
        lines.push(`${domain}\t${includeSub}\t${cPath}\t${secure}\t${exp}\t${c.name}\t${val}`);
      }
      if (lines.length <= 1) {
        throw new Error('JSON cookie export had no valid cookies.');
      }
      return lines.join('\n');
    }
  }

  const dataLines = trimmed.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
  if (!dataLines.some((l) => l.includes('\t'))) {
    throw new Error('Invalid cookies format. Export Netscape cookies.txt or JSON cookies from your browser.');
  }
  return trimmed;
}

export function saveYouTubeCookies(content, user = null, { scope = 'auto' } = {}) {
  const normalized = normalizeCookiesContent(content);
  const admin = isAdminUser(user);
  const useShared = admin && scope !== 'personal';
  const target = useShared ? globalWritableCookieFile() : (userCookieFile(user) || globalWritableCookieFile());
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, normalized + '\n', { encoding: 'utf8', mode: 0o600 });
  return getYouTubeCookiesInfo(user);
}

export function deleteYouTubeCookies(user = null, { scope = 'auto' } = {}) {
  const admin = isAdminUser(user);
  const perUser = userCookieFile(user);
  const removeShared = admin && scope !== 'personal';

  if (!removeShared && perUser) {
    if (fs.existsSync(perUser)) fs.unlinkSync(perUser);
    return getYouTubeCookiesInfo(user);
  }
  if (admin) {
    for (const p of [sharedCookieFilePath(), globalWritableCookieFile(), path.join(process.cwd(), 'cookies.txt')]) {
      if (p && fs.existsSync(p)) fs.unlinkSync(p);
    }
    if (perUser && scope === 'all' && fs.existsSync(perUser)) fs.unlinkSync(perUser);
  }
  return getYouTubeCookiesInfo(user);
}

export function getYouTubeDlArgs(user = null) {
  const extra = [];
  if (process.env.YOUTUBE_JS_RUNTIME !== 'none' && process.execPath) {
    extra.push('--js-runtimes', `node:${process.execPath}`);
  }
  const cookiePath = getYouTubeCookiePath(user);
  if (cookiePath) {
    extra.push('--cookies', cookiePath);
  } else if (process.env.YOUTUBE_COOKIES_BROWSER) {
    extra.push('--cookies-from-browser', process.env.YOUTUBE_COOKIES_BROWSER);
  }

  if (process.env.YOUTUBE_PROXY) {
    extra.push('--proxy', process.env.YOUTUBE_PROXY);
  }

  if (process.env.YOUTUBE_EXTRACTOR_ARGS) {
    extra.push('--extractor-args', process.env.YOUTUBE_EXTRACTOR_ARGS);
  } else if (cookiePath) {
    extra.push('--extractor-args', 'youtube:player_client=web_safari,web');
  } else {
    extra.push('--extractor-args', 'youtube:player_client=tv,web_safari');
  }

  return extra;
}

export function getYouTubeDlCookielessArgs() {
  const extra = [];
  if (process.env.YOUTUBE_JS_RUNTIME !== 'none' && process.execPath) {
    extra.push('--js-runtimes', `node:${process.execPath}`);
  }
  if (process.env.YOUTUBE_PROXY) {
    extra.push('--proxy', process.env.YOUTUBE_PROXY);
  }
  extra.push('--extractor-args', 'youtube:player_client=tv,android_vr');
  return extra;
}

export function formatYtDlpError(err, user = null) {
  const msg = err?.message || String(err || '');
  if (/"yt-dlp" is not installed/.test(msg)) {
    return new Error('yt-dlp is not installed on the server');
  }
  if (/Sign in to confirm you.?re not a bot|LOGIN_REQUIRED|confirm you are not a bot|confirm your age|age.?gate/i.test(msg)) {
    const hasCookies = hasYouTubeCookies(user);
    if (!isAdminUser(user)) {
      return new Error(
        hasCookies
          ? 'YouTube temporarily requested verification on this link (server YouTube session needs refresh or video is age-restricted).\n\nPlease use "Upload a file" to upload the video directly, or contact the workspace admin.'
          : 'YouTube requested verification on automated link import for this video.\n\nHow to continue:\n1. [Fastest] Direct Upload: Click "Switch to File Upload" and upload the video file directly.\n2. Or ask the workspace admin to configure shared YouTube session cookies, or add your own cookies in Cookies Setup.'
      );
    }
    if (hasCookies) {
      return new Error(
        'YouTube verification failed: The configured cookies may be expired, invalid, or lack 18+ age verification for this video. Open "Cookies Setup" to paste fresh cookies (shared for all users), or use Direct Upload.'
      );
    }
    return new Error(
      'YouTube verification required ("Sign in to confirm you\'re not a bot" or Age Restriction). YouTube blocked automated access for this video.\n\n' +
      'How to solve:\n' +
      '1. [Admin Recommended] Click "Cookies Setup" -> upload/paste YouTube cookies (sets shared cookies for all live users), then click "Retry Video Analysis".\n' +
      '2. Direct Upload: Switch to "Upload a file" and upload the video file directly.'
    );
  }
  if (/Video unavailable/i.test(msg)) {
    return new Error('This YouTube video is unavailable, private, or has been removed.');
  }
  if (/Private video/i.test(msg)) {
    return new Error('This YouTube video is private. Please provide a public or unlisted video URL.');
  }
  return err;
}

/** Verifies configured cookies by attempting a lightweight metadata check on YouTube */
export async function testYouTubeCookies(user = null) {
  const cookiePath = getYouTubeCookiePath(user);
  if (!cookiePath) {
    throw new Error('No cookies configured to test. Upload or paste cookies.txt first.');
  }
  const testUrl = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
  try {
    const args = [...getYouTubeDlArgs(user), '--no-playlist', '--skip-download', '--print', '%(title)s', testUrl];
    const { stdout } = await exec('yt-dlp', args, { timeout: 20000 });
    return { ok: true, title: String(stdout).trim() };
  } catch (e) {
    throw formatYtDlpError(e, user);
  }
}

/** Fetch video duration & chapters (if present) using lightweight yt-dlp JSON dump */
export async function fetchYouTubeInfo(u, opts = {}) {
  const url = validateYouTubeUrl(u);
  let stdout;
  try {
    const args = [...getYouTubeDlArgs(opts.user), '--no-playlist', '--dump-single-json', '--skip-download', url];
    ({ stdout } = await exec('yt-dlp', args, opts));
  } catch (e) {
    throw formatYtDlpError(e, opts.user);
  }
  try {
    const raw = JSON.parse(String(stdout || '').trim().split(/\r?\n/).pop() || '{}');
    const dur = Number(raw.duration);
    const chapters = Array.isArray(raw.chapters)
      ? raw.chapters
          .map((ch) => ({
            start: Math.max(0, Number(ch.start_time) || 0),
            end: Math.max(0, Number(ch.end_time) || 0),
            title: String(ch.title || '').trim().slice(0, 120),
          }))
          .filter((ch) => ch.end > ch.start + 1 && ch.title)
      : [];
    return {
      duration: Number.isFinite(dur) && dur > 0 ? dur : null,
      chapters,
      title: raw.title ? String(raw.title).trim().slice(0, 140) : null,
    };
  } catch {
    return { duration: null, chapters: [], title: null };
  }
}

/** Seconds, or null when yt-dlp cannot say. Used to reject huge videos before the download. */
export async function youtubeDuration(u, opts = {}) {
  const info = await fetchYouTubeInfo(u, opts);
  return info.duration;
}

/** Downloads with yt-dlp into dir; returns the file name. Requires the user's rights confirmation upstream. */
export async function downloadYouTube(u, dir, opts = {}) {
  const url = validateYouTubeUrl(u);
  const maxHeight = Math.max(360, Number(opts.maxHeight) || 720);
  const args = [
    ...getYouTubeDlArgs(opts.user),
    '--no-playlist',
    '-f', `bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]/b`,
    '--merge-output-format', 'mp4',
    '-o', path.join(dir, 'source.%(ext)s'),
    url,
  ];
  try {
    await exec('yt-dlp', args, opts);
  } catch (e) {
    throw formatYtDlpError(e, opts.user);
  }
  const f = fs.readdirSync(dir).find((n) => n.startsWith('source.'));
  if (!f) throw new Error('Download finished but no file was found');
  return f;
}

/** Downloads only lightweight audio track (~25-35 MB/hr) for Whisper transcription without downloading full video. */
export async function downloadYouTubeAudioOnly(u, dir, opts = {}) {
  const url = validateYouTubeUrl(u);
  const args = [
    ...getYouTubeDlArgs(opts.user),
    '--no-playlist',
    '-f', 'ba[abr<=96]/ba',
    '-o', path.join(dir, 'audio_src.%(ext)s'),
    url,
  ];
  try {
    await exec('yt-dlp', args, opts);
  } catch (e) {
    throw formatYtDlpError(e, opts.user);
  }
  const f = fs.readdirSync(dir).find((n) => n.startsWith('audio_src.'));
  if (!f) throw new Error('Audio download finished but no file was found');
  return f;
}

/** Downloads only a specific [startSec, endSec] time range at HD quality (720p+/1080p) using yt-dlp sections. */
export async function downloadYouTubeChunk(u, outPath, startSec, endSec, opts = {}) {
  const url = validateYouTubeUrl(u);
  const maxHeight = Math.max(360, Number(opts.maxHeight) || 720);
  const s = Math.max(0, Number(startSec) || 0).toFixed(2);
  const e = Math.max(Number(s) + 2, Number(endSec) || 30).toFixed(2);
  const args = [
    ...getYouTubeDlArgs(opts.user),
    '--no-playlist',
    '--download-sections', `*${s}-${e}`,
    '--force-keyframes-at-cuts',
    '-f', `bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]/b`,
    '--merge-output-format', 'mp4',
    '-o', outPath,
    url,
  ];
  try {
    await exec('yt-dlp', args, { timeout: 180000, ...opts });
  } catch (err) {
    throw formatYtDlpError(err, opts.user);
  }
  if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 1024) {
    throw new Error('Partial chunk download produced empty file');
  }
  return outPath;
}

/** Downloads auto or manual subtitles in json3 format and converts to Whisper-compatible transcript */
export async function downloadYouTubeTranscript(u, dir, opts = {}) {
  const url = validateYouTubeUrl(u);
  const subFilePrefix = path.join(dir, 'ytsub');
  const args = [
    ...getYouTubeDlArgs(opts.user),
    '--no-playlist',
    '--write-auto-sub',
    '--write-sub',
    '--sub-lang', 'en,en-orig,en-US,en-GB',
    '--sub-format', 'json3',
    '--skip-download',
    '-o', `${subFilePrefix}.%(ext)s`,
    url,
  ];
  try {
    await exec('yt-dlp', args, { ...opts, timeout: 35000 });
  } catch (e) {
    console.warn('[youtube] Failed to fetch auto subtitles:', e.message);
    return null;
  }
  const files = fs.readdirSync(dir).filter((f) => f.startsWith('ytsub.') && f.endsWith('.json3'));
  if (!files.length) return null;

  // Prefer original English or primary English
  const chosen =
    files.find((f) => f.includes('en-orig')) ||
    files.find((f) => f.includes('.en.')) ||
    files[0];
  const fullPath = path.join(dir, chosen);

  try {
    const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    const transcript = parseJson3ToTranscript(raw);
    for (const f of files) {
      try {
        fs.unlinkSync(path.join(dir, f));
      } catch {}
    }
    return transcript;
  } catch (err) {
    console.warn('[youtube] Error parsing json3 transcript:', err.message);
    return null;
  }
}

export function parseJson3ToTranscript(raw) {
  const segments = [];
  const events = raw?.events || [];

  for (const ev of events) {
    if (!ev.segs || !ev.segs.length) continue;
    const startSec = (ev.tStartMs || 0) / 1000;
    const durSec = (ev.dDurationMs || 0) / 1000;
    const endSec = startSec + durSec;

    let segText = '';
    const words = [];
    let curTime = startSec;

    for (let i = 0; i < ev.segs.length; i++) {
      const s = ev.segs[i];
      const wText = (s.utf8 || '').replace(/[\r\n]+/g, ' ').trim();
      if (!wText) continue;

      const wStart = s.tOffsetMs != null ? startSec + s.tOffsetMs / 1000 : curTime;
      let nextStart = endSec;
      if (i + 1 < ev.segs.length && ev.segs[i + 1].tOffsetMs != null) {
        nextStart = startSec + ev.segs[i + 1].tOffsetMs / 1000;
      }
      const wEnd = Math.max(wStart + 0.05, Math.min(endSec, nextStart));
      curTime = wEnd;

      words.push({ w: wText, s: Number(wStart.toFixed(3)), e: Number(wEnd.toFixed(3)) });
      segText += (segText ? ' ' : '') + wText;
    }

    if (words.length && segText) {
      segments.push({
        start: Number(startSec.toFixed(3)),
        end: Number(endSec.toFixed(3)),
        text: segText,
        words,
      });
    }
  }

  return { language: 'en', segments };
}

