import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA } from './store.js';

const FEEDBACK_FILE = path.join(DATA, 'feedback.json');
const ALLOWED_CATEGORIES = new Set(['feature', 'bug', 'ux', 'billing', 'other']);
const ALLOWED_STATUSES = new Set(['new', 'reviewed', 'planned', 'resolved']);

function loadFeedback() {
  if (fs.existsSync(FEEDBACK_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(FEEDBACK_FILE, 'utf8'));
      if (Array.isArray(parsed.items)) return parsed.items;
    } catch {}
  }
  return [];
}

let cache = null;
function items() {
  if (!cache) cache = loadFeedback();
  return cache;
}

function saveFeedback() {
  fs.mkdirSync(path.dirname(FEEDBACK_FILE), { recursive: true });
  const tmp = FEEDBACK_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ items: items() }, null, 2));
  fs.renameSync(tmp, FEEDBACK_FILE);
}

export function createFeedback({ user = null, category = 'feature', rating = 5, subject = '', message = '', page = '' } = {}) {
  const cleanMsg = String(message || '').trim().slice(0, 2000);
  const cleanSubject = String(subject || '').trim().slice(0, 140);
  if (cleanMsg.length < 5) {
    throw Object.assign(new Error('Please describe your feedback or suggestion (at least 5 characters).'), { status: 400 });
  }
  const cat = ALLOWED_CATEGORIES.has(String(category).toLowerCase()) ? String(category).toLowerCase() : 'other';
  const numRating = Math.min(5, Math.max(1, Math.round(Number(rating) || 5)));
  const entry = {
    id: 'fb_' + crypto.randomBytes(5).toString('hex'),
    userId: user?.id || null,
    userName: String(user?.name || 'Guest').slice(0, 80),
    userEmail: String(user?.email || '').slice(0, 120),
    category: cat,
    rating: numRating,
    subject: cleanSubject || `${cat.toUpperCase()} Feedback`,
    message: cleanMsg,
    page: String(page || '').slice(0, 80),
    status: 'new',
    adminNote: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  items().unshift(entry);
  if (items().length > 500) items().length = 500;
  saveFeedback();
  return entry;
}

export function listAllFeedback() {
  return items().slice();
}

export function listUserFeedback(userId) {
  if (!userId) return [];
  return items().filter((x) => x.userId === userId);
}

export function updateFeedback(id, { status, adminNote } = {}) {
  const entry = items().find((x) => x.id === id);
  if (!entry) throw Object.assign(new Error('Feedback entry not found'), { status: 404 });
  if (status !== undefined) {
    const cleanSt = String(status).toLowerCase();
    if (!ALLOWED_STATUSES.has(cleanSt)) {
      throw Object.assign(new Error('Invalid feedback status'), { status: 400 });
    }
    entry.status = cleanSt;
  }
  if (adminNote !== undefined) {
    entry.adminNote = String(adminNote || '').trim().slice(0, 500);
  }
  entry.updatedAt = Date.now();
  saveFeedback();
  return entry;
}

export function deleteFeedback(id) {
  const arr = items();
  const idx = arr.findIndex((x) => x.id === id);
  if (idx === -1) throw Object.assign(new Error('Feedback entry not found'), { status: 404 });
  const [removed] = arr.splice(idx, 1);
  saveFeedback();
  return removed;
}
