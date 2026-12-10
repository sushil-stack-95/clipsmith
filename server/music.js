import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { dirs, DATA } from './store.js';
import { ffrun, exec } from './ffmpeg.js';
import { validateYouTubeUrl, getYouTubeDlArgs, formatYtDlpError } from './youtube.js';

// Built-in royalty-free studio background tracks generated cleanly via FFmpeg.
// Drop or upload your own .mp3/.m4a/.wav/.aac/.ogg files via UI or data/music/.
const BUILTIN_TRACKS = {
  'calm-pad': {
    title: 'Calm Lo-Fi Pad',
    category: 'Ambient',
    mood: 'Warm · Soft Chill',
    notes: [220, 277.18, 329.63],
    lp: 900,
    trem: '0.25:d=0.4',
    dur: 60,
    vol: 0.6,
  },
  'bright-pad': {
    title: 'Bright Inspiration',
    category: 'Upbeat',
    mood: 'Positive · Uplifting',
    notes: [261.63, 329.63, 392, 523.25],
    lp: 2400,
    trem: '2:d=0.5',
    dur: 60,
    vol: 0.6,
  },
  'tense-pad': {
    title: 'Dark Suspense Pulse',
    category: 'Dark',
    mood: 'Tension · Mystery',
    notes: [146.83, 174.61, 207.65],
    lp: 700,
    trem: '4:d=0.6',
    dur: 60,
    vol: 0.6,
  },
  'deep-podcast': {
    title: 'Deep Podcast Groove',
    category: 'Podcast',
    mood: 'Warm Sub + Keys',
    notes: [110, 164.81, 196, 246.94],
    lp: 650,
    trem: '1.5:d=0.35',
    echo: '0.8:0.7:120:0.25',
    dur: 30,
    vol: 0.65,
  },
  'cinematic-rise': {
    title: 'Cinematic Documentary',
    category: 'Cinematic',
    mood: 'Epic · Deep Story',
    notes: [98, 146.83, 220, 293.66],
    lp: 1100,
    trem: '0.5:d=0.45',
    echo: '0.8:0.88:180:0.35',
    dur: 30,
    vol: 0.6,
  },
  'focus-minimal': {
    title: 'Minimal Tech Pulse',
    category: 'Upbeat',
    mood: 'Clean · Crisp Focus',
    notes: [261.63, 329.63, 392],
    lp: 1400,
    trem: '3:d=0.55',
    echo: '0.8:0.6:90:0.2',
    dur: 30,
    vol: 0.55,
  },
  'emotional-piano': {
    title: 'Emotional Storytelling',
    category: 'Cinematic',
    mood: 'Heartfelt · Soft Keys',
    notes: [196, 246.94, 293.66, 392],
    lp: 1200,
    trem: '0.8:d=0.3',
    echo: '0.8:0.85:140:0.3',
    dur: 30,
    vol: 0.6,
  },
  'cyber-synth': {
    title: 'Futuristic AI Beat',
    category: 'Dark',
    mood: 'Synthwave · Modern',
    notes: [130.81, 196, 311.13, 392],
    lp: 1800,
    trem: '4:d=0.6',
    echo: '0.8:0.7:100:0.25',
    dur: 30,
    vol: 0.55,
  },
  'lofi-chill-beat': {
    title: 'Lo-Fi Study Groove',
    category: 'Podcast',
    mood: 'Mellow · Warm Rhodes',
    notes: [174.61, 220, 261.63, 329.63],
    lp: 780,
    trem: '1.2:d=0.35',
    echo: '0.8:0.8:160:0.25',
    dur: 30,
    vol: 0.6,
  },
  'viral-phonk-bass': {
    title: 'Dark Phonk Bass',
    category: 'Dark',
    mood: 'Heavy Sub · Shorts Beat',
    notes: [65.41, 130.81, 155.56, 196],
    lp: 520,
    trem: '5:d=0.7',
    echo: '0.75:0.65:95:0.22',
    dur: 30,
    vol: 0.65,
  },
  'indian-ambient-drone': {
    title: 'Indian Raga Drone',
    category: 'Cinematic',
    mood: 'Meditative ·Tanpura Feel',
    notes: [146.83, 220, 293.66, 369.99],
    lp: 1050,
    trem: '0.6:d=0.3',
    echo: '0.85:0.85:200:0.35',
    dur: 30,
    vol: 0.58,
  },
};

export const MUSIC_EXT_RE = /\.(mp3|m4a|wav|aac|ogg)$/i;

export function isAllowedMusicExt(filename) {
  return MUSIC_EXT_RE.test(String(filename || '').trim());
}

export function isBuiltinMusic(file) {
  const key = path.basename(String(file || '')).replace(/\.[^.]+$/, '');
  return Object.prototype.hasOwnProperty.call(BUILTIN_TRACKS, key);
}

export function getSfxPaths() {
  const sfxDir = path.join(dirs.music, '.sfx');
  const drop = path.join(sfxDir, 'drop.wav');
  const whoosh = path.join(sfxDir, 'whoosh.wav');
  return {
    sfxDir,
    drop: fs.existsSync(drop) ? drop : null,
    whoosh: fs.existsSync(whoosh) ? whoosh : null,
  };
}

export async function ensureMusic() {
  fs.mkdirSync(dirs.music, { recursive: true });
  const sfxDir = path.join(dirs.music, '.sfx');
  fs.mkdirSync(sfxDir, { recursive: true });
  const dropPath = path.join(sfxDir, 'drop.wav');
  if (!fs.existsSync(dropPath)) {
    await ffrun([
      '-f', 'lavfi', '-i', 'sine=f=95:d=0.65',
      '-af', 'afade=t=in:d=0.01,afade=t=out:st=0.18:d=0.45,volume=0.85,aformat=channel_layouts=stereo',
      '-ar', '48000', dropPath,
    ]).catch((e) => console.warn('[sfx] could not generate drop.wav:', e.message));
  }
  const whooshPath = path.join(sfxDir, 'whoosh.wav');
  if (!fs.existsSync(whooshPath)) {
    await ffrun([
      '-f', 'lavfi', '-i', 'anoisesrc=c=pink:d=0.35',
      '-af', 'bandpass=f=900:w=600,afade=t=in:d=0.07,afade=t=out:st=0.14:d=0.2,volume=0.7,aformat=channel_layouts=stereo',
      '-ar', '48000', whooshPath,
    ]).catch((e) => console.warn('[sfx] could not generate whoosh.wav:', e.message));
  }
  for (const [name, p] of Object.entries(BUILTIN_TRACKS)) {
    const out = path.join(dirs.music, `${name}.m4a`);
    if (fs.existsSync(out)) continue;
    const args = [];
    p.notes.forEach((f) => args.push('-f', 'lavfi', '-i', `sine=f=${f}:d=${p.dur}`));
    const mix = p.notes.map((_, i) => `[${i}]`).join('');
    const chain = [
      `${mix}amix=inputs=${p.notes.length}:normalize=0`,
      `lowpass=f=${p.lp}`,
      `tremolo=f=${p.trem}`,
      ...(p.echo ? [`aecho=${p.echo}`] : []),
      `volume=${p.vol}`,
      'afade=t=in:d=1.5',
      `afade=t=out:st=${Math.max(1, p.dur - 2)}:d=2`,
      'aformat=channel_layouts=stereo',
    ].join(',');
    await ffrun([
      ...args,
      '-filter_complex', chain,
      '-c:a', 'aac', '-b:a', '128k', out,
    ]).catch((e) => console.warn('[music] could not generate', name, e.message));
  }
}

export function getMusicFilePath(file) {
  const safe = path.basename(String(file || ''));
  if (!safe || !isAllowedMusicExt(safe)) return null;
  const full = path.join(dirs.music, safe);
  return fs.existsSync(full) && fs.statSync(full).isFile() ? full : null;
}

export function buildMusicFilename(originalName) {
  const ext = (path.extname(String(originalName || '')).toLowerCase() || '.mp3').match(MUSIC_EXT_RE)?.[0] || '.mp3';
  const base = path.basename(String(originalName || 'track'), path.extname(String(originalName || '')))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'custom-track';
  const suffix = crypto.randomBytes(2).toString('hex');
  return `custom-${base}-${suffix}${ext}`;
}

const MUSIC_META_FILE = () => path.join(dirs.music, '.meta.json');
const CATALOG_CACHE_FILE = () => path.join(dirs.music, '.catalog.json');
const INCOMPETECH_CATALOG_URL = 'https://incompetech.com/music/royalty-free/pieces.json';
const INCOMPETECH_MP3_BASE = 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/';
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

// Iconic viral copyright-free tracks used across top YouTube Shorts, podcasts & edits
const TRENDING_FILENAMES = new Set([
  'Sneaky Snitch.mp3',
  'Monkeys Spinning Monkeys.mp3',
  'Investigations.mp3',
  'Carefree.mp3',
  'Scheming Weasel faster.mp3',
  'Hidden Agenda.mp3',
  'Crypto.mp3',
  'Chill Wave.mp3',
  'Cipher2.mp3',
  'Fuzzball Parade.mp3',
  'Local Forecast - Elevator.mp3',
  'Fluffing a Duck.mp3',
  'Marty Gots a Plan.mp3',
  'Loopster.mp3',
  'Blip Stream.mp3',
  'Lobby Time.mp3',
  'Run Amok.mp3',
  'Pixelland.mp3',
  'Wallpaper.mp3',
  'Vibing Over Venus.mp3',
  'Inspired.mp3',
  'Beauty Flow.mp3',
  'Laserpack.mp3',
  'Night on the Docks - Sax.mp3',
]);

function loadMusicMeta() {
  try {
    const f = MUSIC_META_FILE();
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')) || {};
  } catch {}
  return {};
}

function saveMusicMeta(meta) {
  try {
    fs.mkdirSync(dirs.music, { recursive: true });
    const f = MUSIC_META_FILE();
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
    fs.renameSync(tmp, f);
  } catch {}
}

export function deleteCustomMusic(file) {
  const safe = path.basename(String(file || ''));
  if (!safe || !isAllowedMusicExt(safe)) {
    throw new Error('Invalid music track');
  }
  if (isBuiltinMusic(safe)) {
    throw new Error('Built-in music library tracks cannot be deleted');
  }
  const full = path.join(dirs.music, safe);
  if (!fs.existsSync(full)) {
    throw new Error('Music track not found');
  }
  fs.unlinkSync(full);
  const meta = loadMusicMeta();
  if (meta[safe]) {
    delete meta[safe];
    saveMusicMeta(meta);
  }
  return listMusic();
}

export function listMusic() {
  fs.mkdirSync(dirs.music, { recursive: true });
  const userMeta = loadMusicMeta();
  const items = fs
    .readdirSync(dirs.music)
    .filter((f) => MUSIC_EXT_RE.test(f))
    .map((f) => {
      const full = path.join(dirs.music, f);
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        return null;
      }
      if (!stat.isFile()) return null;
      const slug = f.replace(/\.[^.]+$/, '');
      const meta = BUILTIN_TRACKS[slug];
      const custom = userMeta[f];
      const cleanName = meta
        ? meta.title
        : custom?.name || slug.replace(/^custom-/, '').replace(/-[0-9a-f]{4}$/i, '').replace(/[-_]+/g, ' ').trim() || f;
      return {
        id: f,
        name: cleanName,
        category: meta ? meta.category : (custom?.category || 'Uploads'),
        mood: meta ? meta.mood : (custom?.mood || 'Custom Upload'),
        credit: custom?.credit || null,
        sourceFilename: custom?.sourceFilename || null,
        builtin: Boolean(meta),
        size: stat.size,
        mtime: stat.mtimeMs,
      };
    })
    .filter(Boolean);

  // Built-in library in curated order first, then newest custom/imported tracks
  const builtinOrder = Object.keys(BUILTIN_TRACKS);
  items.sort((a, b) => {
    if (a.builtin !== b.builtin) return a.builtin ? -1 : 1;
    if (a.builtin) {
      return builtinOrder.indexOf(a.id.replace(/\.[^.]+$/, '')) - builtinOrder.indexOf(b.id.replace(/\.[^.]+$/, ''));
    }
    return b.mtime - a.mtime;
  });
  return items.map(({ mtime, ...rest }) => rest);
}

let catalogMemory = null;
let catalogLoadedAt = 0;

export async function getRoyaltyFreeCatalog() {
  const now = Date.now();
  if (catalogMemory && now - catalogLoadedAt < CATALOG_TTL_MS) {
    return catalogMemory;
  }
  const cacheFile = CATALOG_CACHE_FILE();
  if (fs.existsSync(cacheFile)) {
    try {
      const st = fs.statSync(cacheFile);
      if (now - st.mtimeMs < CATALOG_TTL_MS) {
        const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (Array.isArray(parsed) && parsed.length > 0) {
          catalogMemory = parsed;
          catalogLoadedAt = st.mtimeMs;
          return catalogMemory;
        }
      }
    } catch {}
  }

  const res = await fetch(INCOMPETECH_CATALOG_URL, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Could not fetch music catalog (HTTP ${res.status})`);
  const raw = await res.json();
  if (!Array.isArray(raw)) throw new Error('Invalid music catalog format');

  const normalized = raw
    .filter((x) => x?.filename && x?.title)
    .map((x) => {
      const feel = String(x.feel || '').trim();
      let category = 'Cinematic';
      if (/relax|calm|groov|soft/i.test(feel)) category = 'Podcast';
      else if (/dark|suspense|eerie|mysterious/i.test(feel)) category = 'Dark';
      else if (/bright|uplift|bouncy|humor/i.test(feel)) category = 'Upbeat';
      else if (/ambient/i.test(feel)) category = 'Ambient';
      return {
        title: String(x.title).trim(),
        filename: String(x.filename).trim(),
        length: String(x.length || '').replace(/^00:/, ''),
        bpm: String(x.bpm || ''),
        feel,
        category,
        description: String(x.description || '').slice(0, 140),
        trending: TRENDING_FILENAMES.has(String(x.filename).trim()),
      };
    });

  // Sort curated viral YouTube Shorts hits to the very top
  normalized.sort((a, b) => (a.trending === b.trending ? 0 : a.trending ? -1 : 1));
  catalogMemory = normalized;
  catalogLoadedAt = now;
  try {
    fs.mkdirSync(dirs.music, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(normalized));
  } catch {}
  return catalogMemory;
}

export async function searchMusicCatalog({ q = '', mood = 'Trending', limit = 40 } = {}) {
  const all = await getRoyaltyFreeCatalog();
  const localBySource = new Map();
  for (const m of listMusic()) {
    if (m.sourceFilename) localBySource.set(m.sourceFilename, m.id);
  }
  const query = String(q || '').trim().toLowerCase();
  const moodFilter = String(mood || '').trim().toLowerCase();

  let list = all.filter((item) => {
    if (query) {
      const hay = `${item.title} ${item.feel} ${item.description} ${item.category}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    if (!query && moodFilter === 'trending' && !item.trending) return false;
    if (moodFilter && moodFilter !== 'all' && moodFilter !== 'trending') {
      const hay = `${item.title} ${item.feel} ${item.description} ${item.category}`.toLowerCase();
      if (moodFilter === 'indian' || moodFilter === 'world') {
        if (!/india|raga|sitar|tabla|bollywood|asian|world|ethnic|eastern/.test(hay)) return false;
      } else if (!hay.includes(moodFilter)) {
        return false;
      }
    }
    return true;
  });

  if (!list.length && !query && moodFilter === 'trending') {
    list = all.slice(0, limit);
  }

  return list.slice(0, limit).map((item) => ({
    ...item,
    importedId: localBySource.get(item.filename) || null,
    credit: `"${item.title}" Kevin MacLeod (incompetech.com) Licensed under CC BY 4.0`,
  }));
}

export async function resolveCatalogTrackUrl(filename) {
  const catalog = await getRoyaltyFreeCatalog();
  const entry = catalog.find((x) => x.filename === filename);
  if (!entry) throw new Error('Track not found in copyright-free catalog');
  return {
    entry,
    url: `${INCOMPETECH_MP3_BASE}${encodeURIComponent(entry.filename)}`,
  };
}

export async function importCatalogTrack(filename) {
  const { entry, url } = await resolveCatalogTrackUrl(filename);
  const res = await fetch(url, { signal: AbortSignal.timeout(45000) });
  if (!res.ok) throw new Error(`Failed to download "${entry.title}" (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1024 || buf.length > 25 * 1024 * 1024) {
    throw new Error('Downloaded audio file size is invalid or exceeds 25 MB limit');
  }
  const destName = buildMusicFilename(entry.title + '.mp3');
  const destPath = path.join(dirs.music, destName);
  fs.mkdirSync(dirs.music, { recursive: true });
  fs.writeFileSync(destPath, buf);

  const meta = loadMusicMeta();
  meta[destName] = {
    name: entry.title,
    category: entry.category || 'Trending',
    mood: `${entry.bpm ? `${entry.bpm} BPM · ` : ''}${entry.feel || 'Royalty-Free'}`.slice(0, 60),
    sourceFilename: entry.filename,
    credit: `"${entry.title}" Kevin MacLeod (incompetech.com) Licensed under CC BY 4.0`,
  };
  saveMusicMeta(meta);
  const items = listMusic();
  return { track: items.find((x) => x.id === destName) || { id: destName, name: entry.title }, music: items };
}

function isPrivateIp(ip) {
  const v = net.isIP(ip);
  if (!v) return true;
  if (ip === '127.0.0.1' || ip === '::1' || ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;
  if (ip.startsWith('172.')) {
    const second = Number(ip.split('.')[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (/^(fc|fd|fe80)/i.test(ip)) return true;
  return false;
}

async function assertPublicHttpUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error('Invalid audio URL');
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only HTTP/HTTPS URLs are supported');
  if (u.hostname === 'localhost' || u.hostname.endsWith('.local')) throw new Error('Local URLs are not allowed');
  const addrs = await dns.lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
    throw new Error('URL points to a private or unreachable network address');
  }
  return u;
}

export async function importMusicFromUrl(rawUrl, titleHint = '', user = null) {
  const u = await assertPublicHttpUrl(rawUrl);
  fs.mkdirSync(dirs.music, { recursive: true });
  const isYt = /(^|\.)(youtube\.com|youtu\.be)$/i.test(u.hostname);

  if (isYt) {
    validateYouTubeUrl(u.toString());
    const tmpBase = path.join(dirs.music, `tmp_${crypto.randomBytes(4).toString('hex')}`);
    const outTpl = `${tmpBase}.%(ext)s`;
    try {
      const args = [
        ...getYouTubeDlArgs(user),
        '--no-playlist',
        '-x',
        '--audio-format', 'mp3',
        '--audio-quality', '2',
        '--print', 'after_move:%(title)s',
        '-o', outTpl,
        u.toString(),
      ];
      const { stdout } = await exec('yt-dlp', args, { timeout: 90000 });
      const dlFile = fs.readdirSync(dirs.music).find((f) => f.startsWith(path.basename(tmpBase) + '.'));
      if (!dlFile) throw new Error('Audio extraction finished but file was not found');
      const ytTitle = String(titleHint || stdout || 'YouTube Track').trim().split(/\r?\n/)[0].slice(0, 64);
      const destName = buildMusicFilename(ytTitle + '.mp3');
      fs.renameSync(path.join(dirs.music, dlFile), path.join(dirs.music, destName));
      const meta = loadMusicMeta();
      meta[destName] = { name: ytTitle, category: 'Uploads', mood: 'Imported Audio' };
      saveMusicMeta(meta);
      const items = listMusic();
      return { track: items.find((x) => x.id === destName), music: items };
    } catch (e) {
      for (const f of fs.readdirSync(dirs.music)) {
        if (f.startsWith(path.basename(tmpBase) + '.')) fs.rmSync(path.join(dirs.music, f), { force: true });
      }
      throw formatYtDlpError(e, user);
    }
  }

  const res = await fetch(u.toString(), { signal: AbortSignal.timeout(45000) });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
  const ct = String(res.headers.get('content-type') || '').toLowerCase();
  if (ct && !ct.includes('audio') && !ct.includes('octet-stream') && !ct.includes('mpeg') && !ct.includes('mp4')) {
    throw new Error(`URL did not return an audio file (${ct})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 512 || buf.length > 25 * 1024 * 1024) {
    throw new Error('Audio file size must be between 1 KB and 25 MB');
  }
  const urlName = path.basename(u.pathname) || 'track.mp3';
  const finalName = buildMusicFilename(titleHint ? `${titleHint}${path.extname(urlName) || '.mp3'}` : urlName);
  fs.writeFileSync(path.join(dirs.music, finalName), buf);
  const meta = loadMusicMeta();
  meta[finalName] = { name: titleHint || urlName.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' '), category: 'Uploads', mood: 'Imported Audio' };
  saveMusicMeta(meta);
  const items = listMusic();
  return { track: items.find((x) => x.id === finalName), music: items };
}
