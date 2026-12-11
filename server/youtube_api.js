import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import { URL, URLSearchParams } from 'node:url';
import { DATA } from './store.js';
import { signToken, verifyToken, upsertGoogleUser } from './auth.js';
import { buildShortsDescription } from './highlights.js';

const YT_FILE = path.join(DATA, 'youtube.json');
const UPLOAD_QUOTA_COST = 1600;

function pacificDateStr() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
}

function dailyQuotaLimit() {
  return Math.max(1600, Number(process.env.YOUTUBE_DAILY_QUOTA || 10000));
}

function canAccessChannel(entry, user) {
  if (!entry) return false;
  if (!user || user.role === 'admin') return true;
  return entry.ownerUserId === user.id;
}

function normalizeStore(raw) {
  const store = raw && typeof raw === 'object' ? raw : {};
  if (!store.channels || typeof store.channels !== 'object') {
    store.channels = {};
  }
  if (!store.activeByUser || typeof store.activeByUser !== 'object') {
    store.activeByUser = {};
  }

  // Migrate legacy single-channel fields (`store.tokens` / `store.channel`) seamlessly
  if (store.tokens?.refresh_token) {
    const chId = store.channel?.id || 'default';
    if (!store.channels[chId]) {
      store.channels[chId] = {
        channel: store.channel || { id: chId, title: 'Connected Channel', customUrl: '', thumbnail: '' },
        tokens: store.tokens,
        ownerUserId: 'admin',
        connectedAt: Date.now(),
      };
    }
    if (!store.activeChannelId) store.activeChannelId = chId;
    delete store.tokens;
    delete store.channel;
  }

  for (const entry of Object.values(store.channels)) {
    if (!entry.ownerUserId) entry.ownerUserId = 'admin';
  }

  // Validate activeChannelId still exists
  const ids = Object.keys(store.channels);
  if (!store.activeChannelId || !store.channels[store.activeChannelId]) {
    store.activeChannelId = ids[0] || null;
  }

  // Reset daily quota counter on Pacific midnight
  const todayPt = pacificDateStr();
  if (!store.quota || store.quota.date !== todayPt) {
    store.quota = { date: todayPt, unitsUsed: 0, uploadsToday: 0 };
  }

  return store;
}

function resolveActiveChannelId(store, user = null, preferredId = null) {
  const visibleEntries = Object.values(store.channels).filter((e) => canAccessChannel(e, user));
  const visibleIds = new Set(visibleEntries.map((e) => e.channel.id));
  if (preferredId && visibleIds.has(preferredId)) return preferredId;
  const userId = user?.id || 'admin';
  if (store.activeByUser?.[userId] && visibleIds.has(store.activeByUser[userId])) {
    return store.activeByUser[userId];
  }
  if ((!user || user.role === 'admin') && store.activeChannelId && visibleIds.has(store.activeChannelId)) {
    return store.activeChannelId;
  }
  return visibleEntries[0]?.channel?.id || null;
}

/** Load stored YouTube connection data (multi-channel tokens, active channel, quota) */
export function loadYouTubeStore() {
  if (fs.existsSync(YT_FILE)) {
    try {
      return normalizeStore(JSON.parse(fs.readFileSync(YT_FILE, 'utf8')));
    } catch {
      return normalizeStore({});
    }
  }
  return normalizeStore({});
}

/** Save YouTube connection data atomically */
export function saveYouTubeStore(data) {
  const normalized = normalizeStore(data);
  const tmp = YT_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2));
  fs.renameSync(tmp, YT_FILE);
  return normalized;
}

/** Switch active default YouTube channel for this user */
export function switchYouTubeChannel(channelId, user = null) {
  const store = loadYouTubeStore();
  const entry = channelId ? store.channels[channelId] : null;
  if (!entry || !canAccessChannel(entry, user)) {
    throw new Error('Selected YouTube channel is not connected for your account');
  }
  const userId = user?.id || 'admin';
  store.activeByUser[userId] = channelId;
  if (!user || user.role === 'admin') store.activeChannelId = channelId;
  saveYouTubeStore(store);
  return getYouTubeStatus(null, user);
}

/** Clear YouTube tokens for one channel (or active channel if omitted) */
export function disconnectYouTube(channelId = null, user = null) {
  const store = loadYouTubeStore();
  const targetId = resolveActiveChannelId(store, user, channelId);
  const entry = targetId ? store.channels[targetId] : null;
  if (entry && canAccessChannel(entry, user)) {
    delete store.channels[targetId];
  }
  const userId = user?.id || 'admin';
  if (store.activeByUser?.[userId] === targetId) {
    delete store.activeByUser[userId];
  }
  saveYouTubeStore(store);
}

/** Get active YouTube OAuth client ID & Secret from .env, custom store, or Google Login OAuth */
export function getYouTubeCredentials() {
  const store = loadYouTubeStore();
  const hasYtEnv = Boolean(process.env.YOUTUBE_CLIENT_ID && process.env.YOUTUBE_CLIENT_SECRET);
  const clientId = process.env.YOUTUBE_CLIENT_ID || store.credentials?.clientId || process.env.GOOGLE_CLIENT_ID || '';
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET || store.credentials?.clientSecret || process.env.GOOGLE_CLIENT_SECRET || '';
  const redirectUri = process.env.YOUTUBE_REDIRECT_URI || store.credentials?.redirectUri || '';
  const credSource = hasYtEnv
    ? 'env'
    : store.credentials?.clientId
      ? 'custom'
      : (process.env.GOOGLE_CLIENT_ID ? 'google_env' : 'none');
  return {
    clientId: clientId.trim(),
    clientSecret: clientSecret.trim(),
    redirectUri: redirectUri.trim(),
    credSource,
    envManaged: Boolean(hasYtEnv || (!store.credentials?.clientId && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET)),
  };
}

/** Get Google Sign-In OAuth client ID & Secret (falls back to YouTube credentials) */
export function getGoogleLoginCredentials() {
  const yt = getYouTubeCredentials();
  const clientId = (process.env.GOOGLE_CLIENT_ID || yt.clientId || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || yt.clientSecret || '').trim();
  return { clientId, clientSecret };
}

/** Save client ID & Secret into store */
export function saveYouTubeCredentials({ clientId, clientSecret, redirectUri }) {
  const store = loadYouTubeStore();
  store.credentials = {
    clientId: String(clientId || '').trim(),
    clientSecret: String(clientSecret || '').trim(),
    redirectUri: String(redirectUri || '').trim(),
  };
  saveYouTubeStore(store);
}

export function isGoogleLoginConfigured() {
  if (process.env.YOUTUBE_MOCK === '1') return true;
  const { clientId, clientSecret } = getGoogleLoginCredentials();
  return Boolean(clientId && clientSecret);
}

export function isYouTubeConfigured() {
  if (process.env.YOUTUBE_MOCK === '1') return true;
  const { clientId, clientSecret } = getYouTubeCredentials();
  return Boolean(clientId && clientSecret);
}

export function getQuotaStatus(storeObj = null) {
  const store = storeObj || loadYouTubeStore();
  const limit = dailyQuotaLimit();
  const unitsUsed = store.quota?.unitsUsed || 0;
  const uploadsToday = store.quota?.uploadsToday || 0;
  const maxUploads = Math.floor(limit / UPLOAD_QUOTA_COST);
  const remainingUnits = Math.max(0, limit - unitsUsed);
  const remainingUploads = Math.floor(remainingUnits / UPLOAD_QUOTA_COST);
  return {
    date: store.quota?.date || pacificDateStr(),
    unitsUsed,
    limit,
    uploadsToday,
    maxUploads,
    remainingUploads,
    costPerUpload: UPLOAD_QUOTA_COST,
  };
}

function recordQuotaUsage(units = UPLOAD_QUOTA_COST) {
  const store = loadYouTubeStore();
  store.quota.unitsUsed = (store.quota.unitsUsed || 0) + units;
  store.quota.uploadsToday = (store.quota.uploadsToday || 0) + 1;
  saveYouTubeStore(store);
}

function markQuotaExhausted() {
  const store = loadYouTubeStore();
  store.quota.unitsUsed = Math.max(store.quota.unitsUsed || 0, dailyQuotaLimit());
  saveYouTubeStore(store);
}

export function getYouTubeStatus(channelId = null, user = null) {
  const store = loadYouTubeStore();
  const configured = isYouTubeConfigured();
  const activeId = resolveActiveChannelId(store, user, channelId);
  const activeEntry = activeId ? store.channels[activeId] : null;
  const connected = (process.env.YOUTUBE_MOCK === '1') || Boolean(activeEntry?.tokens?.refresh_token);

  const channels = Object.values(store.channels)
    .filter((entry) => canAccessChannel(entry, user))
    .map((entry) => ({
      ...entry.channel,
      isActive: entry.channel.id === activeId,
      connectedAt: entry.connectedAt || null,
    }));

  if (process.env.YOUTUBE_MOCK === '1' && channels.length === 0) {
    channels.push({
      id: 'UC_MOCK_CHANNEL',
      title: 'Mock YouTube Channel',
      customUrl: '@mockcreator',
      thumbnail: '',
      isActive: true,
    });
  }

  const ytCreds = getYouTubeCredentials();
  return {
    configured,
    connected,
    activeChannelId: activeId || (process.env.YOUTUBE_MOCK === '1' ? 'UC_MOCK_CHANNEL' : null),
    channel: connected ? (activeEntry?.channel || { id: 'UC_MOCK_CHANNEL', title: 'Mock YouTube Channel', customUrl: '@mockcreator' }) : null,
    channels,
    quota: getQuotaStatus(store),
    clientId: ytCreds.clientId ? `${ytCreds.clientId.slice(0, 12)}...` : null,
    credSource: ytCreds.credSource,
    envManaged: ytCreds.envManaged,
  };
}

/** Compute default redirect URI for YouTube connect if not explicitly defined */
function resolveRedirectUri(reqHost, overrideUri) {
  if (overrideUri) return overrideUri;
  const creds = getYouTubeCredentials();
  if (creds.redirectUri) return creds.redirectUri;
  const host = reqHost || `localhost:${process.env.PORT || 3000}`;
  const proto = host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https';
  return `${proto}://${host}/api/youtube/callback`;
}

/** Compute default redirect URI for Google Login */
function resolveGoogleLoginRedirectUri(reqHost, overrideUri) {
  if (overrideUri) return overrideUri;
  if (process.env.GOOGLE_REDIRECT_URI) return process.env.GOOGLE_REDIRECT_URI.trim();
  const host = reqHost || `localhost:${process.env.PORT || 3000}`;
  const proto = host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https';
  return `${proto}://${host}/api/auth/google/callback`;
}

/** Generate Google Sign-In OAuth URL (openid + email + profile only — zero unverified scope warning) */
export function getGoogleLoginAuthUrl(reqHost, redirectUriOverride) {
  const { clientId } = getGoogleLoginCredentials();
  if (!clientId && process.env.YOUTUBE_MOCK !== '1') {
    throw new Error('Google OAuth Client ID is not configured.');
  }

  const redirectUri = resolveGoogleLoginRedirectUri(reqHost, redirectUriOverride);
  const state = signToken({ ytOAuth: true, mode: 'google_login', redirectUri, exp: Date.now() + 15 * 60 * 1000 });
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', 'openid email profile');
  u.searchParams.set('prompt', 'select_account');
  u.searchParams.set('state', state);
  return { url: u.toString(), redirectUri };
}

/** Generate Google OAuth 2.0 Auth URL for connecting a creator's YouTube channel or Brand Account */
export function getYouTubeAuthUrl(reqHost, redirectUriOverride, user = null) {
  const { clientId } = getYouTubeCredentials();
  if (!clientId && process.env.YOUTUBE_MOCK !== '1') {
    throw new Error('YouTube Client ID is not configured. Add YOUTUBE_CLIENT_ID to .env or settings.');
  }

  const redirectUri = resolveRedirectUri(reqHost, redirectUriOverride);
  const state = signToken({
    ytOAuth: true,
    mode: 'youtube_connect',
    userId: user?.id || 'admin',
    redirectUri,
    exp: Date.now() + 15 * 60 * 1000,
  });
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('response_type', 'code');
  // Standard YouTube scopes (no special Google verification required)
  // youtube scope includes: full access + age-gated content (18+) + upload + read
  u.searchParams.set('scope', [
    'https://www.googleapis.com/auth/youtube',           // Full access (includes 18+ content, upload, read)
    'https://www.googleapis.com/auth/youtube.upload',    // Explicit upload permission
    'https://www.googleapis.com/auth/youtube.readonly'   // Explicit read permission
  ].join(' '));
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('include_granted_scopes', 'true');
  u.searchParams.set('prompt', 'consent select_account');
  if (user?.email && !['admin@local', 'local'].includes(user.email)) {
    u.searchParams.set('login_hint', user.email);
  }
  u.searchParams.set('state', state);
  return { url: u.toString(), redirectUri };
}

export function verifyYouTubeOAuthState(state) {
  if (process.env.YOUTUBE_MOCK === '1') return { ytOAuth: true, mode: 'youtube_connect', userId: 'admin' };
  if (!state) return null;
  const payload = verifyToken(state);
  return (payload?.ytOAuth || payload?.mode === 'google_login') ? payload : null;
}

async function exchangeOAuthCodeForTokens(code, redirectUri, creds = null) {
  const { clientId, clientSecret } = creds || getYouTubeCredentials();
  if (!clientId || !clientSecret) {
    throw new Error('Missing Google OAuth Client ID or Client Secret');
  }

  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error_description || data.error || 'Failed to exchange Google authorization code');
  }

  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expiry_date: Date.now() + ((data.expires_in || 3600) - 120) * 1000,
    scope: data.scope,
  };
}

async function fetchYouTubeChannelWithToken(accessToken) {
  try {
    const cRes = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!cRes.ok) return null;
    const cData = await cRes.json();
    const item = cData.items?.[0];
    if (!item) return null;
    return {
      id: item.id,
      title: item.snippet?.title || 'YouTube Channel',
      customUrl: item.snippet?.customUrl || '',
      thumbnail: item.snippet?.thumbnails?.default?.url || '',
    };
  } catch (err) {
    console.warn('[youtube] Failed to fetch channel details:', err.message);
    return null;
  }
}

/** Exchange code for Google Sign-In user + link same-account YouTube channel if authorized */
export async function exchangeGoogleLoginCode(code, redirectUri) {
  if (process.env.YOUTUBE_MOCK === '1') {
    const user = upsertGoogleUser({ sub: 'mock_sub_1', email: 'googleuser@gmail.com', name: 'Google Creator', picture: '' });
    return { user, channel: null };
  }

  const creds = getGoogleLoginCredentials();
  const tokens = await exchangeOAuthCodeForTokens(code, redirectUri, creds);
  const uRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const profile = await uRes.json().catch(() => ({}));
  if (!uRes.ok || !profile.email) {
    throw new Error('Could not retrieve Google account profile/email');
  }

  const user = upsertGoogleUser({
    sub: profile.sub,
    email: profile.email,
    name: profile.name,
    picture: profile.picture,
  });

  // Also link the YouTube channel for this Google account if YouTube scopes were granted
  let channel = null;
  const hasYtScope = String(tokens.scope || '').includes('youtube');
  if (hasYtScope) {
    channel = await fetchYouTubeChannelWithToken(tokens.access_token);
    if (channel) {
      const store = loadYouTubeStore();
      const existing = store.channels[channel.id];
      if (!tokens.refresh_token && existing?.tokens?.refresh_token) {
        tokens.refresh_token = existing.tokens.refresh_token;
      }
      if (tokens.refresh_token) {
        store.channels[channel.id] = {
          channel,
          tokens,
          oauthClientId: creds.clientId,
          ownerUserId: user.id,
          ownerEmail: user.email,
          connectedAt: existing?.connectedAt || Date.now(),
        };
        store.activeByUser[user.id] = channel.id;
        saveYouTubeStore(store);
      }
    }
  }

  return { user, channel };
}

/** Exchange code for tokens & upsert channel into multi-channel store */
export async function exchangeYouTubeCode(code, redirectUri, { ownerUserId = 'admin' } = {}) {
  if (process.env.YOUTUBE_MOCK === '1') {
    const store = loadYouTubeStore();
    const channel = { id: 'UC_MOCK_CHANNEL', title: 'Test Channel', customUrl: '@testcreator', thumbnail: '' };
    store.channels[channel.id] = {
      channel,
      tokens: { access_token: 'mock_token', refresh_token: 'mock_refresh', expiry_date: Date.now() + 3600000 },
      ownerUserId,
      connectedAt: Date.now(),
    };
    store.activeByUser[ownerUserId] = channel.id;
    if (ownerUserId === 'admin') store.activeChannelId = channel.id;
    return saveYouTubeStore(store);
  }

  const creds = getYouTubeCredentials();
  const tokens = await exchangeOAuthCodeForTokens(code, redirectUri, creds);
  const channel = (await fetchYouTubeChannelWithToken(tokens.access_token)) || {
    id: `ch_${Date.now()}`,
    title: 'YouTube Channel',
    customUrl: '',
    thumbnail: '',
  };

  const store = loadYouTubeStore();
  const existing = store.channels[channel.id];
  if (!tokens.refresh_token && existing?.tokens?.refresh_token) {
    tokens.refresh_token = existing.tokens.refresh_token;
  }
  store.channels[channel.id] = {
    channel,
    tokens,
    oauthClientId: creds.clientId,
    ownerUserId,
    connectedAt: existing?.connectedAt || Date.now(),
  };
  store.activeByUser[ownerUserId] = channel.id;
  if (ownerUserId === 'admin') store.activeChannelId = channel.id;
  return saveYouTubeStore(store);
}

/** Get a valid access token for the given (or active) channel, refreshing if needed */
export async function getValidYouTubeAccessToken(channelId = null, user = null) {
  if (process.env.YOUTUBE_MOCK === '1') return 'mock_token';

  const store = loadYouTubeStore();
  const targetId = resolveActiveChannelId(store, user, channelId);
  const entry = targetId ? store.channels[targetId] : null;
  if (!entry || !canAccessChannel(entry, user)) {
    throw new Error('Selected YouTube channel is not connected or belongs to another account.');
  }
  const tokens = entry.tokens;
  if (!tokens?.refresh_token) {
    throw new Error('YouTube is not connected. Please connect a YouTube channel first.');
  }

  const now = Date.now();
  if (tokens.access_token && tokens.expiry_date && tokens.expiry_date > now) {
    return tokens.access_token;
  }

  // Refresh expired access token using the same Client ID that issued this refresh token
  const ytCreds = getYouTubeCredentials();
  const googleCreds = getGoogleLoginCredentials();
  const legacyCreds = {
    clientId: (process.env.LEGACY_YOUTUBE_CLIENT_ID || '').trim(),
    clientSecret: (process.env.LEGACY_YOUTUBE_CLIENT_SECRET || '').trim(),
  };
  const candidates = [ytCreds, googleCreds, legacyCreds];
  const matched = entry.oauthClientId ? candidates.find((c) => c.clientId && c.clientId === entry.oauthClientId) : null;
  const creds = matched || ytCreds;
  const { clientId, clientSecret } = creds;
  if (!clientId || !clientSecret) {
    throw new Error('Missing YouTube Client ID or Client Secret');
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: tokens.refresh_token,
    grant_type: 'refresh_token',
  });

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.error === 'invalid_grant') {
      disconnectYouTube(targetId, user);
      throw new Error(`YouTube authorization for "${entry.channel?.title || targetId}" expired or was revoked. Please reconnect.`);
    }
    throw new Error(data.error_description || data.error || 'Failed to refresh YouTube access token');
  }

  tokens.access_token = data.access_token;
  tokens.expiry_date = Date.now() + ((data.expires_in || 3600) - 120) * 1000;
  saveYouTubeStore(store);
  return tokens.access_token;
}

/**
 * Upload a Short to YouTube with optional predefined scheduled publish time.
 */
export async function setYouTubeThumbnail(videoId, thumbnailPath, accessToken) {
  if (!videoId || !thumbnailPath || !fs.existsSync(thumbnailPath)) return { skipped: true, reason: 'missing_file' };
  const imgBuf = fs.readFileSync(thumbnailPath);
  if (!imgBuf.length || imgBuf.length > 2 * 1024 * 1024) {
    return { skipped: true, reason: 'size_out_of_range' };
  }

  // Wait briefly until YouTube finishes initial video processing (required before thumbnails.set on Shorts)
  for (let i = 0; i < 12; i++) {
    try {
      const stRes = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=processingDetails&id=${encodeURIComponent(videoId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (stRes.ok) {
        const stData = await stRes.json();
        const status = stData.items?.[0]?.processingDetails?.processingStatus;
        if (status === 'succeeded') break;
        if (status === 'failed' || status === 'terminated') {
          return { skipped: true, reason: `processing_${status}` };
        }
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 3000));
  }

  const res = await fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}&uploadType=media`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'image/jpeg',
      'Content-Length': String(imgBuf.length),
    },
    body: imgBuf,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.warn(`[youtube] thumbnails.set failed for ${videoId} (${res.status}):`, errText.slice(0, 200));
    return { skipped: true, reason: errText.slice(0, 120) || `HTTP ${res.status}` };
  }
  return { applied: true };
}

export async function uploadShortToYouTube({
  filePath,
  thumbnailPath = null,
  title,
  description,
  hashtags = [],
  publishAt = null,
  privacyStatus = 'public',
  channelId = null,
  user = null,
  onProgress = null,
}) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Video file does not exist: ${filePath}`);
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  if (fileSize < 1000) {
    throw new Error('Video file is empty or corrupted');
  }

  // Check local quota tracker before burning bandwidth
  const q = getQuotaStatus();
  if (process.env.YOUTUBE_MOCK !== '1' && q.remainingUploads < 1) {
    throw new Error(`Daily YouTube API quota reached (${q.uploadsToday}/${q.maxUploads} uploads used today). Resets at midnight Pacific Time.`);
  }

  // Mock upload mode
  if (process.env.YOUTUBE_MOCK === '1') {
    onProgress?.(30);
    await new Promise((r) => setTimeout(r, 100));
    onProgress?.(80);
    await new Promise((r) => setTimeout(r, 100));
    onProgress?.(100);
    recordQuotaUsage(UPLOAD_QUOTA_COST);
    const mockId = 'mock_' + Math.random().toString(36).slice(2, 9);
    return {
      id: mockId,
      videoUrl: `https://youtube.com/shorts/${mockId}`,
      publishAt: publishAt ? new Date(publishAt).toISOString() : null,
      privacyStatus: publishAt ? 'private' : privacyStatus,
      title,
      channelId: channelId || 'UC_MOCK_CHANNEL',
    };
  }

  const store = loadYouTubeStore();
  const targetChannelId = resolveActiveChannelId(store, user, channelId);
  const chMeta = store.channels[targetChannelId]?.channel || {};
  const targetChannelTitle = chMeta.title || 'YouTube Channel';
  const targetChannelHandle = chMeta.customUrl || '';
  const chSlug = String(targetChannelHandle || targetChannelTitle).replace(/^@+/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const accessToken = await getValidYouTubeAccessToken(targetChannelId, user);

  // Prepare Short Title: Max 100 chars, ensure #Shorts is present
  let cleanTitle = String(title || 'Short Clip').trim();
  if (!cleanTitle.toLowerCase().includes('#shorts')) {
    cleanTitle = cleanTitle.slice(0, 91).trim() + ' #Shorts';
  } else {
    cleanTitle = cleanTitle.slice(0, 100);
  }

  // Prepare Tags: Clean strings without #
  const tags = Array.from(new Set([
    'Shorts',
    'shorts',
    ...(chSlug ? [chSlug] : []),
    ...hashtags.map((h) => String(h).replace(/^[#\s]+/, '').trim()).filter(Boolean),
  ])).slice(0, 30);

  // Prepare Description: Text + Channel Mention + Like/Subscribe/Share CTA + hashtags + #Shorts
  const baseBody = buildShortsDescription({
    description,
    title: cleanTitle,
    channelTitle: targetChannelTitle,
    channelHandle: targetChannelHandle,
  });
  const hashList = Array.from(new Set([
    ...hashtags.map((h) => (h.startsWith('#') ? h : `#${h}`)),
    ...(chSlug ? [`#${chSlug}`] : []),
    '#Shorts',
  ]));
  const fullDesc = `${baseBody}\n\n${hashList.join(' ')}`.trim();

  // Determine privacy status and scheduling
  let finalPrivacy = ['public', 'unlisted', 'private'].includes(privacyStatus) ? privacyStatus : 'public';
  let scheduledDate = null;
  if (publishAt) {
    const d = new Date(publishAt);
    if (isNaN(d.getTime())) {
      throw new Error('Invalid scheduled publish date format. Use ISO 8601.');
    }
    if (d.getTime() <= Date.now() + 60000) {
      throw new Error('Scheduled publish time must be at least 2 minutes in the future.');
    }
    scheduledDate = d.toISOString();
    finalPrivacy = 'private';
  }

  const metadata = {
    snippet: {
      title: cleanTitle,
      description: fullDesc,
      tags,
      categoryId: '22',
    },
    status: {
      privacyStatus: finalPrivacy,
      ...(scheduledDate ? { publishAt: scheduledDate } : {}),
      selfDeclaredMadeForKids: false,
    },
  };

  // Step 1: Initiate Resumable Upload
  const initRes = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': 'video/mp4',
      'X-Upload-Content-Length': String(fileSize),
    },
    body: JSON.stringify(metadata),
  });

  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => '');
    let errJson = {};
    try { errJson = JSON.parse(errText); } catch {}
    const msg = errJson.error?.message || errText;
    if (errJson.error?.errors?.some((e) => e.reason === 'quotaExceeded')) {
      markQuotaExhausted();
      throw new Error('YouTube daily upload quota exceeded (10,000 units/day limit reached). Wait for midnight Pacific reset or request an increase.');
    }
    throw new Error(`YouTube upload initiation failed: ${msg}`);
  }

  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) {
    throw new Error('YouTube API did not return an upload URL');
  }

  // Record quota as soon as upload session starts (YouTube charges on videos.insert regardless)
  recordQuotaUsage(UPLOAD_QUOTA_COST);

  // Step 2: Stream the video file bytes to the resumable upload URL
  return new Promise((resolve, reject) => {
    const parsed = new URL(uploadUrl);
    const client = parsed.protocol === 'http:' ? http : https;

    const req = client.request(
      parsed,
      {
        method: 'PUT',
        headers: {
          'Content-Length': fileSize,
          'Content-Type': 'video/mp4',
        },
      },
      (res) => {
        let respData = '';
        res.on('data', (c) => (respData += c));
        res.on('end', async () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const body = JSON.parse(respData);
              const videoId = body.id;
              let thumbnailResult = null;
              if (videoId && thumbnailPath && fs.existsSync(thumbnailPath)) {
                thumbnailResult = await setYouTubeThumbnail(videoId, thumbnailPath, accessToken).catch((e) => ({ skipped: true, reason: e.message }));
              }
              resolve({
                id: videoId,
                videoUrl: `https://youtube.com/shorts/${videoId}`,
                publishAt: body.status?.publishAt || scheduledDate,
                privacyStatus: body.status?.privacyStatus || finalPrivacy,
                title: body.snippet?.title || cleanTitle,
                channelId: targetChannelId,
                channelTitle: targetChannelTitle,
                thumbnailStatus: thumbnailResult?.applied ? 'applied' : (thumbnailResult?.reason || null),
              });
            } catch {
              resolve({
                id: null,
                raw: respData,
                publishAt: scheduledDate,
                privacyStatus: finalPrivacy,
                title: cleanTitle,
                channelId: targetChannelId,
                channelTitle: targetChannelTitle,
              });
            }
          } else {
            let errMsg = respData;
            try {
              const parsedErr = JSON.parse(respData);
              errMsg = parsedErr.error?.message || respData;
            } catch {}
            reject(new Error(`YouTube video upload failed (${res.statusCode}): ${errMsg}`));
          }
        });
      }
    );

    req.on('error', (err) => reject(new Error(`Network error during YouTube upload: ${err.message}`)));

    const stream = fs.createReadStream(filePath);
    let sent = 0;
    stream.on('data', (chunk) => {
      sent += chunk.length;
      if (onProgress) {
        const pct = Math.min(99, Math.round((sent / fileSize) * 100));
        onProgress(pct);
      }
    });
    stream.pipe(req);
  });
}
