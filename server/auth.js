import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA } from './store.js';
import { getTableMap, syncUsersTable } from './db.js';

const COOKIE_NAME = 'cliphunt_sid';
const SECRET_FILE = path.join(DATA, '.session_secret');
const USERS_FILE = path.join(DATA, 'users.json');
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// Rate limit login/register attempts per IP to mitigate brute-force guessing
const failedAttempts = new Map();
const MAX_FAILS = 5;
const LOCK_MS = 60 * 1000;

let cachedSecret = null;
function getSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16) {
    return process.env.SESSION_SECRET.trim();
  }
  if (cachedSecret) return cachedSecret;
  if (fs.existsSync(SECRET_FILE)) {
    const s = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (s.length >= 32) {
      cachedSecret = s;
      return cachedSecret;
    }
  }
  cachedSecret = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(SECRET_FILE, cachedSecret, { mode: 0o600 });
  } catch {
    // Fallback in-memory secret if data dir is read-only
  }
  return cachedSecret;
}

export function loadUsers() {
  return getTableMap('users');
}

export function saveUsers(users) {
  syncUsersTable(users);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPasswordHash(password, stored) {
  if (!stored || typeof stored !== 'string' || !stored.includes(':')) return false;
  const [salt, hex] = stored.split(':');
  if (!salt || !hex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function adminEmailSet() {
  return new Set(
    String(process.env.ADMIN_EMAILS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

export function isAdminEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  return Boolean(clean && adminEmailSet().has(clean));
}

export function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    picture: u.picture || null,
    authProvider: u.authProvider || 'password',
    hasPassword: Boolean(u.passwordHash),
    role: isAdminEmail(u.email) ? 'admin' : (u.role === 'admin' ? 'admin' : 'user'),
    active: u.active !== false,
    theme: ['light', 'dark', 'system'].includes(u.theme) ? u.theme : 'system',
    referralCode: u.referralCode || null,
    referredBy: u.referredBy || null,
    createdAt: u.createdAt || null,
    lastLoginAt: u.lastLoginAt || null,
  };
}

export function isRegistrationEnabled() {
  return process.env.ALLOW_REGISTRATION !== '0';
}

export function isAuthEnabled() {
  if (process.env.AUTH_MODE === 'open') return false;
  if (Boolean((process.env.APP_PASSWORD || '').trim())) return true;
  if (process.env.AUTH_MODE === 'required') return true;
  return Object.keys(loadUsers()).length > 0;
}

function makeReferralCode() {
  return 'CH' + crypto.randomBytes(3).toString('hex').toUpperCase();
}

export function findUserByReferralCode(code) {
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return null;
  const users = loadUsers();
  const u = Object.values(users).find((x) => String(x.referralCode || '').toUpperCase() === clean);
  return u ? publicUser(u) : null;
}

export function ensureUserReferralCode(userId) {
  if (!userId || userId === 'admin') return null;
  const users = loadUsers();
  const u = users[userId];
  if (!u) return null;
  if (!u.referralCode) {
    u.referralCode = makeReferralCode();
    users[userId] = u;
    saveUsers(users);
  }
  return u.referralCode;
}

function createUserRecord({ name, email, password, role = 'user', referralCode = '' }) {
  const cleanName = String(name || '').trim().slice(0, 80);
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPassword = String(password || '');

  if (cleanName.length < 2) {
    const err = new Error('Name must be at least 2 characters');
    err.status = 400;
    throw err;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    const err = new Error('Please enter a valid email address');
    err.status = 400;
    throw err;
  }
  if (cleanPassword.length < 6) {
    const err = new Error('Password must be at least 6 characters');
    err.status = 400;
    throw err;
  }

  const users = loadUsers();
  if (Object.values(users).some((u) => u.email === cleanEmail)) {
    const err = new Error('An account with this email already exists');
    err.status = 409;
    throw err;
  }

  const cleanRef = String(referralCode || '').trim().toUpperCase();
  const referrer = cleanRef
    ? Object.values(users).find((u) => String(u.referralCode || '').toUpperCase() === cleanRef)
    : null;

  const id = (role === 'admin' ? 'adm_' : 'u_') + crypto.randomBytes(5).toString('hex');
  const user = {
    id,
    name: cleanName,
    email: cleanEmail,
    role: role === 'admin' ? 'admin' : 'user',
    active: true,
    passwordHash: hashPassword(cleanPassword),
    referralCode: makeReferralCode(),
    referredBy: referrer ? referrer.id : null,
    createdAt: Date.now(),
  };
  users[id] = user;
  saveUsers(users);
  return publicUser(user);
}

export function registerUser({ name, email, password, referralCode = '' }) {
  if (!isRegistrationEnabled()) {
    const err = new Error('User registration is disabled on this server');
    err.status = 403;
    throw err;
  }
  // Self-registration is strictly locked to end-user role ('user').
  return createUserRecord({ name, email, password, role: 'user', referralCode });
}

export function createAdminUser({ name, email, password }) {
  return createUserRecord({ name, email, password, role: 'admin' });
}

export function seedDefaultAdmin() {
  const email = String(process.env.SEED_ADMIN_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.SEED_ADMIN_PASSWORD || '');
  const name = String(process.env.SEED_ADMIN_NAME || 'Super Admin').trim().slice(0, 80);
  if (!email || password.length < 6) return null;

  const users = loadUsers();
  let existing = Object.values(users).find((u) => u.email === email);
  if (existing) {
    let changed = false;
    if (existing.role !== 'admin') { existing.role = 'admin'; changed = true; }
    if (existing.active === false) { existing.active = true; changed = true; }
    if (!existing.passwordHash || !verifyPasswordHash(password, existing.passwordHash)) {
      existing.passwordHash = hashPassword(password);
      changed = true;
    }
    if (changed) {
      users[existing.id] = existing;
      saveUsers(users);
      console.log(`[auth] Promoted/updated seeded admin: ${email}`);
    }
    return publicUser(existing);
  }

  const created = createAdminUser({ name, email, password });
  console.log(`[auth] Seeded default admin account: ${email}`);
  return created;
}

export function upsertGoogleUser({ sub, email, name, picture }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanSub = String(sub || '').trim();
  const cleanName = String(name || cleanEmail.split('@')[0] || 'Creator').trim().slice(0, 80);
  if (!cleanEmail) {
    throw new Error('Google account email is required');
  }

  const users = loadUsers();
  let user = Object.values(users).find((u) => (cleanSub && u.googleSub === cleanSub) || u.email === cleanEmail);
  if (user) {
    if (user.active === false) {
      const err = new Error('Your account has been deactivated by an administrator.');
      err.status = 403;
      throw err;
    }
    user.googleSub = cleanSub || user.googleSub;
    if (cleanName && (!user.name || user.authProvider === 'google')) user.name = cleanName;
    if (picture) user.picture = picture;
    user.lastLoginAt = Date.now();
    users[user.id] = user;
    saveUsers(users);
    return publicUser(user);
  }

  const id = 'u_' + crypto.randomBytes(5).toString('hex');
  user = {
    id,
    name: cleanName,
    email: cleanEmail,
    googleSub: cleanSub || null,
    picture: picture || null,
    authProvider: 'google',
    role: 'user',
    active: true,
    passwordHash: null,
    createdAt: Date.now(),
    lastLoginAt: Date.now(),
  };
  users[id] = user;
  saveUsers(users);
  return publicUser(user);
}

export function verifyAdminPassword(candidate) {
  const expected = (process.env.APP_PASSWORD || '').trim();
  if (!expected) return false;
  if (typeof candidate !== 'string') return false;
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function authenticateCredentials({ email, password, requireRole = null }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const pass = String(password || '');
  if (!pass) return null;

  // 1. Registered user lookup by email
  if (cleanEmail) {
    const users = loadUsers();
    const user = Object.values(users).find((u) => u.email === cleanEmail);
    if (user && verifyPasswordHash(pass, user.passwordHash)) {
      if (user.active === false) {
        const err = new Error('Your account has been deactivated by an administrator.');
        err.status = 403;
        throw err;
      }
      const pub = publicUser(user);
      if (requireRole && pub.role !== requireRole) {
        const err = new Error('Admin privileges required for this portal');
        err.status = 403;
        throw err;
      }
      user.lastLoginAt = Date.now();
      saveUsers(users);
      return pub;
    }
  }

  // 2. Workspace Admin fallback via APP_PASSWORD (when email is omitted or 'admin'/'admin@local')
  if ((!cleanEmail || cleanEmail === 'admin' || cleanEmail === 'admin@local') && verifyAdminPassword(pass)) {
    return { id: 'admin', name: 'Admin', email: 'admin@local', role: 'admin', active: true, authProvider: 'env', hasPassword: true };
  }

  return null;
}

export function listAllUsers() {
  return Object.values(loadUsers())
    .map(publicUser)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export function setUserActiveStatus(targetUserId, active, actorUser = null) {
  if (!targetUserId || targetUserId === 'admin') {
    const err = new Error('Root Workspace Admin status cannot be changed');
    err.status = 400;
    throw err;
  }
  if (actorUser?.id === targetUserId && !active) {
    const err = new Error('You cannot deactivate your own active Admin account');
    err.status = 400;
    throw err;
  }
  const users = loadUsers();
  const user = users[targetUserId];
  if (!user) {
    const err = new Error('User not found');
    err.status = 404;
    throw err;
  }
  user.active = Boolean(active);
  users[targetUserId] = user;
  saveUsers(users);
  return publicUser(user);
}

export function deleteUserAccount(targetUserId, actorUser = null) {
  if (!targetUserId || targetUserId === 'admin') {
    const err = new Error('Root Workspace Admin account cannot be deleted');
    err.status = 400;
    throw err;
  }
  if (actorUser?.id === targetUserId) {
    const err = new Error('You cannot delete your own active Admin account');
    err.status = 400;
    throw err;
  }
  const users = loadUsers();
  if (!users[targetUserId]) {
    const err = new Error('User not found');
    err.status = 404;
    throw err;
  }
  delete users[targetUserId];
  saveUsers(users);
  return { deletedId: targetUserId };
}

export function updateUserPassword(sessionUser, { currentPassword = '', newPassword = '' } = {}) {
  if (!sessionUser?.id) {
    const err = new Error('Authentication required');
    err.status = 401;
    throw err;
  }
  if (sessionUser.id === 'admin') {
    const err = new Error('Workspace Admin password is managed in server .env (APP_PASSWORD)');
    err.status = 400;
    throw err;
  }
  const cleanNew = String(newPassword || '');
  if (cleanNew.length < 6 || cleanNew.length > 128) {
    const err = new Error('New password must be between 6 and 128 characters');
    err.status = 400;
    throw err;
  }

  const users = loadUsers();
  const user = users[sessionUser.id] || Object.values(users).find((u) => u.email === sessionUser.email);
  if (!user) {
    const err = new Error('User account record not found');
    err.status = 404;
    throw err;
  }

  if (user.passwordHash) {
    if (!verifyPasswordHash(String(currentPassword || ''), user.passwordHash)) {
      const err = new Error('Current password is incorrect');
      err.status = 400;
      throw err;
    }
  }

  user.passwordHash = hashPassword(cleanNew);
  user.passwordUpdatedAt = Date.now();
  users[user.id] = user;
  saveUsers(users);
  return publicUser(user);
}

export function setUserTheme(sessionUser, theme) {
  const clean = String(theme || 'system').toLowerCase();
  if (!['light', 'dark', 'system'].includes(clean)) {
    throw Object.assign(new Error('Theme must be light, dark, or system'), { status: 400 });
  }
  if (!sessionUser?.id || sessionUser.id === 'admin') {
    return { theme: clean };
  }
  const users = loadUsers();
  const user = users[sessionUser.id] || Object.values(users).find((u) => u.email === sessionUser.email);
  if (!user) return { theme: clean };
  user.theme = clean;
  users[user.id] = user;
  saveUsers(users);
  return { theme: clean };
}

export function signToken(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', getSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = crypto.createHmac('sha256', getSecret()).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function getRequestUser(req) {
  if (!isAuthEnabled()) {
    return { id: 'admin', name: 'Workspace', email: 'local', role: 'admin' };
  }

  const apiKey = (process.env.API_SECRET || '').trim();
  const authHeader = req.headers.authorization || '';
  if (apiKey && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    const a = crypto.createHash('sha256').update(token).digest();
    const b = crypto.createHash('sha256').update(apiKey).digest();
    if (crypto.timingSafeEqual(a, b)) {
      return { id: 'admin', name: 'API Admin', email: 'api@local', role: 'admin' };
    }
  }

  const cookies = parseCookies(req);
  const sess = verifyToken(cookies[COOKIE_NAME]);
  if (!sess?.ok) return null;
  const users = sess.userId && sess.userId !== 'admin' ? loadUsers() : {};
  const stored = sess.userId && sess.userId !== 'admin' ? users[sess.userId] : null;
  if (sess.userId && sess.userId !== 'admin') {
    if (!stored || stored.active === false) return null;
  }
  return {
    id: sess.userId || 'admin',
    name: stored?.name || sess.name || 'Admin',
    email: stored?.email || sess.email || 'admin@local',
    picture: stored?.picture || null,
    authProvider: stored ? (stored.authProvider || 'password') : 'env',
    hasPassword: stored ? Boolean(stored.passwordHash) : true,
    active: stored ? stored.active !== false : true,
    role: isAdminEmail(stored?.email || sess.email) ? 'admin' : (stored?.role === 'admin' ? 'admin' : (sess.userId === 'admin' ? 'admin' : 'user')),
  };
}

export function isRequestAuthenticated(req) {
  return Boolean(getRequestUser(req));
}

export function createSessionCookie(req, user = null) {
  const u = user || { id: 'admin', name: 'Admin', email: 'admin@local', role: 'admin' };
  const token = signToken({
    ok: true,
    userId: u.id,
    name: u.name,
    email: u.email,
    role: u.role || 'user',
    iat: Date.now(),
    exp: Date.now() + SESSION_TTL_MS,
  });
  const isHttps = req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket?.encrypted);
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookie() {
  return `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;
}

export function checkLoginRateLimit(req) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
  const entry = failedAttempts.get(ip);
  if (!entry) return { allowed: true, ip };
  if (entry.lockUntil && Date.now() < entry.lockUntil) {
    const retrySec = Math.ceil((entry.lockUntil - Date.now()) / 1000);
    return { allowed: false, retrySec, ip };
  }
  if (entry.lockUntil && Date.now() >= entry.lockUntil) {
    failedAttempts.delete(ip);
  }
  return { allowed: true, ip };
}

export function recordLoginResult(ip, success) {
  if (success) {
    failedAttempts.delete(ip);
    return;
  }
  const entry = failedAttempts.get(ip) || { count: 0, lockUntil: 0 };
  entry.count += 1;
  if (entry.count >= MAX_FAILS) {
    entry.lockUntil = Date.now() + LOCK_MS;
    entry.count = 0;
  }
  failedAttempts.set(ip, entry);
}

export function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}
