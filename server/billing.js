import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA } from './store.js';
import { isAuthEnabled } from './auth.js';
import { getTableMap, getKv, syncBillingStore } from './db.js';

const CREDITS_FILE = path.join(DATA, 'credits.json');

export const FREE_STARTER_CREDITS = Math.max(0, Number(process.env.FREE_STARTER_CREDITS ?? 20));

export const DEFAULT_PLANS = [
  {
    id: 'weekly',
    kind: 'plan',
    name: 'Weekly Pass',
    priceInr: 199,
    credits: 300,
    durationDays: 7,
    badge: '₹39 w/ WELCOME80',
    active: true,
    features: [
      '300 Rollover Credits (never expire)',
      'Up to ~2.5 hrs podcast + ~15–20 Shorts',
      'AI Highlights, Captions, Logo & YouTube Schedule',
    ],
  },
  {
    id: 'monthly',
    kind: 'plan',
    name: 'Creator Monthly',
    priceInr: 599,
    credits: 1200,
    durationDays: 30,
    badge: 'Most Popular',
    active: true,
    features: [
      '1,200 Rollover Credits (never expire)',
      'Up to ~10 hrs video + ~80 Shorts',
      'Unlocks ₹199 / ₹399 Extra Credit Top-Ups',
    ],
  },
  {
    id: 'pro',
    kind: 'plan',
    name: 'Pro Monthly',
    priceInr: 1299,
    credits: 3500,
    durationDays: 30,
    badge: 'High Volume',
    active: true,
    features: [
      '3,500 Rollover Credits (never expire)',
      'Up to ~28 hrs video + ~250 Shorts',
      'Unlocks Data-Style Booster Top-Ups',
    ],
  },
  {
    id: 'yearly',
    kind: 'plan',
    name: 'Yearly Creator',
    priceInr: 4999,
    credits: 14400,
    durationDays: 365,
    badge: 'Best Value',
    active: true,
    features: [
      '14,400 Rollover Credits (1,200/mo avg)',
      'Full 365-Day Active Plan Access',
      'Unlocks Extra Credit Top-Ups all year',
    ],
  },
];

export const DEFAULT_TOPUPS = [
  {
    id: 'topup_600',
    kind: 'topup',
    name: '600 Credits Data Top-Up',
    priceInr: 199,
    credits: 600,
    rateNote: '₹0.33/credit · More value than base plan',
    requiresActivePlan: true,
    active: true,
  },
  {
    id: 'topup_1500',
    kind: 'topup',
    name: '1,500 Credits Booster Pack',
    priceInr: 399,
    credits: 1500,
    rateNote: '₹0.26/credit · Maximum value add-on',
    requiresActivePlan: true,
    active: true,
  },
];

export const DEFAULT_COUPONS = {
  WELCOME80: {
    code: 'WELCOME80',
    discountPct: 80,
    fixedInr: 39,
    plans: ['weekly'],
    oncePerUser: true,
    active: true,
    label: '80% OFF First Week (₹39 Trial)',
  },
  CLIP20: {
    code: 'CLIP20',
    discountPct: 20,
    fixedInr: 0,
    plans: ['weekly', 'monthly', 'pro'],
    oncePerUser: false,
    active: true,
    label: '20% OFF Launch Discount',
  },
  PRO20: {
    code: 'PRO20',
    discountPct: 20,
    fixedInr: 0,
    plans: ['pro'],
    oncePerUser: false,
    active: true,
    label: '20% OFF Pro Plan',
  },
  YEAR15: {
    code: 'YEAR15',
    discountPct: 15,
    fixedInr: 0,
    plans: ['yearly'],
    oncePerUser: false,
    active: true,
    label: '15% OFF Yearly Plan',
  },
};

function cloneDefaults() {
  return {
    plans: JSON.parse(JSON.stringify(DEFAULT_PLANS)),
    topups: JSON.parse(JSON.stringify(DEFAULT_TOPUPS)),
    coupons: JSON.parse(JSON.stringify(DEFAULT_COUPONS)),
  };
}

function loadStore() {
  const def = cloneDefaults();
  const cat = getKv('catalog', null);
  return {
    wallets: getTableMap('wallets', 'user_id'),
    orders: getTableMap('orders', 'order_id'),
    processedPayments: getTableMap('processed_payments', 'payment_id'),
    catalog: {
      plans: Array.isArray(cat?.plans) ? cat.plans : def.plans,
      topups: Array.isArray(cat?.topups) ? cat.topups : def.topups,
      coupons: cat?.coupons && typeof cat.coupons === 'object' ? cat.coupons : def.coupons,
    },
  };
}

let storeCache = null;
function getStore() {
  if (!storeCache) storeCache = loadStore();
  return storeCache;
}

function saveStore() {
  syncBillingStore(getStore());
}

export function getCatalog({ includeInactive = false } = {}) {
  const c = getStore().catalog || cloneDefaults();
  return {
    plans: includeInactive ? c.plans : c.plans.filter((p) => p.active !== false),
    topups: includeInactive ? c.topups : c.topups.filter((t) => t.active !== false),
    coupons: includeInactive
      ? c.coupons
      : Object.fromEntries(Object.entries(c.coupons || {}).filter(([, v]) => v && v.active !== false)),
  };
}

export function isRazorpayEnabled() {
  return Boolean((process.env.RAZORPAY_KEY_ID || '').trim() && (process.env.RAZORPAY_KEY_SECRET || '').trim());
}

export function isMeteringExempt(user) {
  if (process.env.CREDITS_ENFORCED === '0') return true;
  if (!isAuthEnabled()) return true;
  if (!user || user.role === 'admin' || user.id === 'admin') return true;
  return false;
}

function ensureWallet(userId) {
  const id = String(userId || 'admin');
  const s = getStore();
  if (!s.wallets[id]) {
    s.wallets[id] = {
      balance: FREE_STARTER_CREDITS,
      planId: null,
      planName: 'Free Preview',
      planExpiresAt: 0,
      usedCoupons: [],
      totalPurchasedCredits: 0,
      totalSpentCredits: 0,
      ledger: FREE_STARTER_CREDITS > 0
        ? [{
            id: 'tx_' + crypto.randomBytes(4).toString('hex'),
            at: Date.now(),
            type: 'bonus',
            delta: FREE_STARTER_CREDITS,
            balanceAfter: FREE_STARTER_CREDITS,
            note: 'Welcome preview credits (never expire)',
          }]
        : [],
    };
    saveStore();
  }
  return s.wallets[id];
}

export function grantReferralBonus(userId, amount, note = 'Referral bonus', refId = null) {
  const amt = Math.max(0, Number(amount) || 0);
  if (!userId || userId === 'admin' || !amt) return null;
  const w = ensureWallet(userId);
  w.balance = Number(((w.balance || 0) + amt).toFixed(2));
  w.referralCreditsEarned = Number(((w.referralCreditsEarned || 0) + amt).toFixed(2));
  w.ledger.unshift({
    id: 'tx_' + crypto.randomBytes(4).toString('hex'),
    at: Date.now(),
    type: 'bonus',
    kind: 'referral',
    delta: amt,
    balanceAfter: w.balance,
    refId,
    note: String(note || 'Referral bonus').slice(0, 120),
  });
  if (w.ledger.length > 100) w.ledger.length = 100;
  saveStore();
  return w;
}

export function markReferralPurchaseRewarded(userId) {
  if (!userId) return false;
  const w = ensureWallet(userId);
  if (w.referralPurchaseRewarded) return false;
  w.referralPurchaseRewarded = true;
  saveStore();
  return true;
}

export function getWalletSummary(user) {
  const uid = user?.id || 'admin';
  const w = ensureWallet(uid);
  const now = Date.now();
  const planActive = Boolean(w.planExpiresAt && w.planExpiresAt > now);
  const cat = getCatalog({ includeInactive: false });
  const ledger = w.ledger || [];
  let analysisCreditsSpent = 0;
  let renderCreditsSpent = 0;
  let refundedCredits = 0;
  let totalAnalyzedSec = 0;
  let totalRenderedSec = 0;
  let analysisEvents = 0;
  let renderEvents = 0;
  for (const tx of ledger) {
    const amt = Math.abs(Number(tx.delta) || 0);
    const kind = tx.kind || (String(tx.note || '').startsWith('Analyze:') ? 'analysis' : String(tx.note || '').startsWith('Render:') ? 'render' : tx.type);
    if (tx.type === 'spend' && kind === 'analysis') {
      analysisCreditsSpent += amt;
      totalAnalyzedSec += Number(tx.durationSec) || 0;
      analysisEvents++;
    } else if (tx.type === 'spend' && kind === 'render') {
      renderCreditsSpent += amt;
      totalRenderedSec += Number(tx.durationSec) || 0;
      renderEvents++;
    } else if (tx.type === 'refund') {
      refundedCredits += amt;
    }
  }
  return {
    userId: uid,
    exempt: isMeteringExempt(user),
    balance: Number((w.balance || 0).toFixed(2)),
    planId: w.planId,
    planName: planActive ? (w.planName || w.planId) : (w.planId ? `${w.planName} (Expired — credits safe)` : 'Free Preview'),
    planActive,
    planExpiresAt: w.planExpiresAt || 0,
    usedCoupons: w.usedCoupons || [],
    totalPurchasedCredits: w.totalPurchasedCredits || 0,
    totalSpentCredits: Number((w.totalSpentCredits || 0).toFixed(2)),
    stats: {
      analysisCreditsSpent: Number(analysisCreditsSpent.toFixed(2)),
      renderCreditsSpent: Number(renderCreditsSpent.toFixed(2)),
      refundedCredits: Number(refundedCredits.toFixed(2)),
      totalAnalyzedSec: Math.round(totalAnalyzedSec),
      totalRenderedSec: Math.round(totalRenderedSec),
      analysisEvents,
      renderEvents,
    },
    ledger: ledger.slice(0, 100),
    rates: {
      sourcePerMin: 1,
      renderPerSec: 0.25,
    },
    razorpayEnabled: isRazorpayEnabled(),
    plans: cat.plans,
    topups: cat.topups,
    coupons: cat.coupons,
  };
}

export function calcAnalysisCredits(durationSec) {
  return Math.max(1, Math.ceil((Number(durationSec) || 60) / 60));
}

export function calcRenderCredits(clipDurationSec) {
  return Math.max(1, Math.round((Number(clipDurationSec) || 20) * 0.25));
}

export function chargeCredits(user, amount, { reason = 'Usage', refId = null, kind = '', durationSec = 0, details = '', videoTitle = '' } = {}) {
  const amt = Math.max(0, Number(amount) || 0);
  if (!amt || isMeteringExempt(user)) {
    return { charged: 0, balance: ensureWallet(user?.id).balance, exempt: true };
  }
  const w = ensureWallet(user.id);
  if (w.balance + 0.001 < amt) {
    const err = new Error(
      `Insufficient credits (need ${amt} cr, you have ${Math.floor(w.balance)} cr). Open Usage & Plans to top up or grab the ₹39 Trial Week (WELCOME80).`
    );
    err.status = 402;
    throw err;
  }
  w.balance = Math.max(0, Number((w.balance - amt).toFixed(2)));
  w.totalSpentCredits = Number(((w.totalSpentCredits || 0) + amt).toFixed(2));
  w.ledger.unshift({
    id: 'tx_' + crypto.randomBytes(4).toString('hex'),
    at: Date.now(),
    type: 'spend',
    kind: kind || (String(reason).startsWith('Analyze:') ? 'analysis' : String(reason).startsWith('Render:') ? 'render' : 'spend'),
    durationSec: Math.max(0, Math.round(Number(durationSec) || 0)),
    details: String(details || '').slice(0, 160),
    videoTitle: String(videoTitle || '').slice(0, 160),
    delta: -amt,
    balanceAfter: w.balance,
    refId,
    note: reason,
  });
  if (w.ledger.length > 100) w.ledger.length = 100;
  saveStore();
  return { charged: amt, balance: w.balance, exempt: false };
}

export function refundCredits(user, amount, { reason = 'Refund', refId = null, kind = 'refund', durationSec = 0, details = '', videoTitle = '' } = {}) {
  const amt = Math.max(0, Number(amount) || 0);
  if (!amt || isMeteringExempt(user)) return { refunded: 0 };
  const w = ensureWallet(user.id);
  w.balance = Number((w.balance + amt).toFixed(2));
  w.totalSpentCredits = Math.max(0, Number(((w.totalSpentCredits || 0) - amt).toFixed(2)));
  w.ledger.unshift({
    id: 'tx_' + crypto.randomBytes(4).toString('hex'),
    at: Date.now(),
    type: 'refund',
    kind: kind || 'refund',
    durationSec: Math.max(0, Math.round(Number(durationSec) || 0)),
    details: String(details || '').slice(0, 160),
    videoTitle: String(videoTitle || '').slice(0, 160),
    delta: amt,
    balanceAfter: w.balance,
    refId,
    note: reason,
  });
  if (w.ledger.length > 100) w.ledger.length = 100;
  saveStore();
  return { refunded: amt, balance: w.balance };
}

export function quoteCheckout(user, { itemId, couponCode = '' } = {}) {
  const cat = getCatalog({ includeInactive: false });
  const item = cat.plans.find((p) => p.id === itemId) || cat.topups.find((t) => t.id === itemId);
  if (!item) {
    const err = new Error('Selected plan or top-up not found or inactive');
    err.status = 400;
    throw err;
  }
  const w = ensureWallet(user?.id);
  const now = Date.now();
  const planActive = Boolean(w.planExpiresAt && w.planExpiresAt > now);

  if (item.kind === 'topup' && !planActive) {
    const err = new Error('Top-Up packs are only available while you have an active Weekly, Monthly, or Yearly plan.');
    err.status = 400;
    throw err;
  }

  let finalInr = item.priceInr;
  let appliedCoupon = null;
  const cleanCode = String(couponCode || '').trim().toUpperCase();
  if (cleanCode) {
    if (item.kind === 'topup') {
      const err = new Error('Coupons cannot be applied on already discounted Data Top-Up packs');
      err.status = 400;
      throw err;
    }
    const cp = cat.coupons[cleanCode];
    if (!cp || cp.active === false) {
      const err = new Error(`Invalid or inactive coupon code "${cleanCode}"`);
      err.status = 400;
      throw err;
    }
    if (Array.isArray(cp.plans) && cp.plans.length && !cp.plans.includes(item.id)) {
      const err = new Error(`Coupon ${cleanCode} only applies to: ${cp.plans.join(', ')}`);
      err.status = 400;
      throw err;
    }
    if (cp.oncePerUser && (w.usedCoupons || []).includes(cleanCode)) {
      const err = new Error(`Coupon ${cleanCode} has already been used on your account`);
      err.status = 400;
      throw err;
    }
    finalInr = cp.fixedInr > 0 ? cp.fixedInr : Math.max(1, Math.round(item.priceInr * (1 - cp.discountPct / 100)));
    appliedCoupon = cp;
  }

  const discountInr = Math.max(0, item.priceInr - finalInr);
  const subtotalInr = Math.max(1, finalInr);
  const taxPct = Math.max(0, Math.min(50, Number(process.env.BILLING_TAX_PCT ?? 18) || 0));
  const taxLabel = String(process.env.BILLING_TAX_LABEL || (taxPct > 0 ? `GST (${taxPct}%)` : 'Tax (0%)'));
  const taxInr = taxPct > 0 ? Math.round(subtotalInr * (taxPct / 100)) : 0;
  const totalInr = subtotalInr + taxInr;

  return {
    item,
    coupon: appliedCoupon,
    listInr: item.priceInr,
    discountInr,
    subtotalInr,
    taxPct,
    taxLabel,
    taxInr,
    finalInr: totalInr,
    amountPaise: totalInr * 100,
    credits: item.credits,
  };
}

export async function createRazorpayOrder(user, { itemId, couponCode = '' } = {}) {
  if (!isRazorpayEnabled()) {
    const err = new Error('Razorpay payment gateway is not configured on this server');
    err.status = 503;
    throw err;
  }
  if (!user?.id) {
    const err = new Error('Please sign in first');
    err.status = 401;
    throw err;
  }
  const quote = quoteCheckout(user, { itemId, couponCode });
  const keyId = process.env.RAZORPAY_KEY_ID.trim();
  const keySec = process.env.RAZORPAY_KEY_SECRET.trim();
  const receipt = `ch_${user.id}_${Date.now()}`.slice(0, 40);

  const res = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${keyId}:${keySec}`).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount: quote.amountPaise,
      currency: 'INR',
      receipt,
      notes: {
        userId: user.id,
        email: user.email || '',
        itemId: quote.item.id,
        coupon: quote.coupon?.code || '',
      },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) {
    throw new Error(data.error?.description || `Razorpay order creation failed (${res.status})`);
  }

  const s = getStore();
  s.orders[data.id] = {
    orderId: data.id,
    userId: user.id,
    itemId: quote.item.id,
    kind: quote.item.kind,
    itemName: quote.item.name,
    credits: quote.credits,
    durationDays: quote.item.durationDays || 0,
    couponCode: quote.coupon?.code || null,
    amountPaise: quote.amountPaise,
    finalInr: quote.finalInr,
    createdAt: Date.now(),
    status: 'created',
  };
  saveStore();

  return {
    orderId: data.id,
    amountPaise: quote.amountPaise,
    currency: 'INR',
    keyId,
    quote,
    prefill: {
      name: user.name || '',
      email: user.email && user.email.includes('@') ? user.email : '',
    },
  };
}

function fulfillOrder(orderId, paymentId) {
  const s = getStore();
  if (s.processedPayments[paymentId]) {
    const rec = s.orders[orderId];
    return { alreadyProcessed: true, wallet: ensureWallet(rec?.userId) };
  }
  const order = s.orders[orderId];
  if (!order) {
    const err = new Error('Order record not found');
    err.status = 404;
    throw err;
  }

  const w = ensureWallet(order.userId);
  w.balance = Number(((w.balance || 0) + order.credits).toFixed(2));
  w.totalPurchasedCredits = (w.totalPurchasedCredits || 0) + order.credits;

  if (order.kind === 'plan' && order.durationDays > 0) {
    const baseTime = Math.max(Date.now(), w.planExpiresAt || 0);
    w.planId = order.itemId;
    w.planName = order.itemName;
    w.planExpiresAt = baseTime + order.durationDays * 86400 * 1000;
  }
  if (order.couponCode) {
    w.usedCoupons = Array.from(new Set([...(w.usedCoupons || []), order.couponCode]));
  }

  w.ledger.unshift({
    id: 'tx_' + crypto.randomBytes(4).toString('hex'),
    at: Date.now(),
    type: order.kind === 'topup' ? 'topup' : 'purchase',
    delta: order.credits,
    balanceAfter: w.balance,
    refId: paymentId,
    note: `${order.itemName} (₹${order.finalInr}${order.couponCode ? ` · ${order.couponCode}` : ''})`,
  });
  if (w.ledger.length > 100) w.ledger.length = 100;

  order.status = 'paid';
  order.paymentId = paymentId;
  order.paidAt = Date.now();
  s.processedPayments[paymentId] = { orderId, at: Date.now() };
  saveStore();
  return { alreadyProcessed: false, wallet: w };
}

export function verifyRazorpayPayment(user, { orderId, paymentId, signature } = {}) {
  if (!isRazorpayEnabled()) throw new Error('Razorpay is not configured');
  if (!orderId || !paymentId || !signature) throw new Error('Missing Razorpay payment fields');

  const s = getStore();
  const order = s.orders[orderId];
  if (!order) throw new Error('Order not found');
  if (user?.role !== 'admin' && order.userId !== user?.id) {
    const err = new Error('Order belongs to another account');
    err.status = 403;
    throw err;
  }

  const expected = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET.trim())
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  const sigBuf = Buffer.from(String(signature));
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    const err = new Error('Payment signature verification failed');
    err.status = 400;
    throw err;
  }

  fulfillOrder(orderId, paymentId);
  return getWalletSummary(user);
}

export function handleRazorpayWebhook(rawBody, signatureHeader) {
  const secret = (process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!secret || !signatureHeader) return { ok: false };
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const sigBuf = Buffer.from(String(signatureHeader));
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    const err = new Error('Invalid webhook signature');
    err.status = 400;
    throw err;
  }
  const event = JSON.parse(rawBody);
  if (event.event === 'payment.captured' || event.event === 'order.paid') {
    const pay = event.payload?.payment?.entity;
    const ordId = pay?.order_id || event.payload?.order?.entity?.id;
    const payId = pay?.id || `wh_${ordId}`;
    if (ordId && getStore().orders[ordId]) {
      fulfillOrder(ordId, payId);
    }
  }
  return { ok: true };
}

// ---------- Admin RBAC Management ----------
export function adminAdjustCredits(targetUserId, delta, reason = '', grantPlanDays = 0) {
  const numDelta = Number(delta);
  if (!Number.isFinite(numDelta) || numDelta === 0) {
    const err = new Error('Credit adjustment must be a non-zero number');
    err.status = 400;
    throw err;
  }
  const w = ensureWallet(targetUserId);
  const nextBal = Math.max(0, Number(((w.balance || 0) + numDelta).toFixed(2)));
  const actualDelta = Number((nextBal - (w.balance || 0)).toFixed(2));
  w.balance = nextBal;
  if (actualDelta > 0) w.totalPurchasedCredits = (w.totalPurchasedCredits || 0) + actualDelta;
  if (Number(grantPlanDays) > 0) {
    const base = Math.max(Date.now(), w.planExpiresAt || 0);
    w.planId = w.planId || 'admin_grant';
    w.planName = w.planName && w.planName !== 'Free Preview' ? w.planName : 'Admin Plan';
    w.planExpiresAt = base + Number(grantPlanDays) * 86400 * 1000;
  }
  w.ledger.unshift({
    id: 'tx_' + crypto.randomBytes(4).toString('hex'),
    at: Date.now(),
    type: numDelta > 0 ? 'admin_add' : 'admin_remove',
    delta: actualDelta,
    balanceAfter: w.balance,
    note: String(reason || (numDelta > 0 ? 'Admin added credits' : 'Admin deducted credits')).slice(0, 120),
  });
  if (w.ledger.length > 100) w.ledger.length = 100;
  saveStore();
  return getWalletSummary({ id: targetUserId, role: 'user' });
}

export function deleteWallet(userId) {
  const s = getStore();
  if (s.wallets[userId]) {
    delete s.wallets[userId];
    saveStore();
  }
}

export function adminUpsertPlan(data = {}) {
  const s = getStore();
  const kind = data.kind === 'topup' ? 'topup' : 'plan';
  const id = String(data.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!id) throw Object.assign(new Error('Plan ID is required (e.g. weekly, monthly, topup_1000)'), { status: 400 });
  const name = String(data.name || '').trim().slice(0, 80);
  const priceInr = Math.max(1, Math.round(Number(data.priceInr) || 0));
  const credits = Math.max(1, Math.round(Number(data.credits) || 0));
  if (!name) throw Object.assign(new Error('Plan name is required'), { status: 400 });

  const arr = kind === 'topup' ? s.catalog.topups : s.catalog.plans;
  const idx = arr.findIndex((x) => x.id === id);
  const record = kind === 'topup'
    ? {
        id,
        kind: 'topup',
        name,
        priceInr,
        credits,
        rateNote: String(data.rateNote || `₹${(priceInr / credits).toFixed(2)}/credit`).slice(0, 120),
        requiresActivePlan: data.requiresActivePlan !== false,
        active: data.active !== false,
      }
    : {
        id,
        kind: 'plan',
        name,
        priceInr,
        credits,
        durationDays: Math.max(1, Math.round(Number(data.durationDays) || 30)),
        badge: String(data.badge || '').trim().slice(0, 40),
        active: data.active !== false,
        features: Array.isArray(data.features) && data.features.length
          ? data.features.map((f) => String(f).trim()).filter(Boolean).slice(0, 8)
          : [`${credits.toLocaleString()} Rollover Credits`, `${Math.max(1, Math.round(Number(data.durationDays) || 30))}-Day Plan`],
      };

  if (idx >= 0) arr[idx] = { ...arr[idx], ...record };
  else arr.push(record);
  saveStore();
  return record;
}

export function adminDeletePlan(id) {
  const s = getStore();
  const cleanId = String(id || '').trim();
  const pLen = s.catalog.plans.length;
  const tLen = s.catalog.topups.length;
  s.catalog.plans = s.catalog.plans.filter((p) => p.id !== cleanId);
  s.catalog.topups = s.catalog.topups.filter((t) => t.id !== cleanId);
  if (s.catalog.plans.length === pLen && s.catalog.topups.length === tLen) {
    throw Object.assign(new Error('Plan or top-up not found'), { status: 404 });
  }
  saveStore();
  return { deletedId: cleanId };
}

export function adminUpsertCoupon(data = {}) {
  const s = getStore();
  const code = String(data.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (!code || code.length < 3) throw Object.assign(new Error('Coupon code must be at least 3 characters'), { status: 400 });
  const discountPct = Math.min(95, Math.max(0, Number(data.discountPct) || 0));
  const fixedInr = Math.max(0, Math.round(Number(data.fixedInr) || 0));
  if (!discountPct && !fixedInr) throw Object.assign(new Error('Set either discount % or fixed ₹ price'), { status: 400 });
  const plans = Array.isArray(data.plans)
    ? data.plans.map((p) => String(p).trim()).filter(Boolean)
    : String(data.plans || '').split(',').map((p) => p.trim()).filter(Boolean);

  s.catalog.coupons[code] = {
    code,
    discountPct,
    fixedInr,
    plans: plans.length ? plans : ['weekly', 'monthly', 'pro', 'yearly'],
    oncePerUser: Boolean(data.oncePerUser),
    active: data.active !== false,
    label: String(data.label || (fixedInr > 0 ? `Flat ₹${fixedInr}` : `${discountPct}% OFF`)).trim().slice(0, 80),
  };
  saveStore();
  return s.catalog.coupons[code];
}

export function adminDeleteCoupon(code) {
  const s = getStore();
  const clean = String(code || '').trim().toUpperCase();
  if (!s.catalog.coupons[clean]) throw Object.assign(new Error('Coupon not found'), { status: 404 });
  delete s.catalog.coupons[clean];
  saveStore();
  return { deletedCode: clean };
}

export function adminBillingOverview() {
  const s = getStore();
  const orders = Object.values(s.orders || {}).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const paid = orders.filter((o) => o.status === 'paid');
  const totalRevenueInr = paid.reduce((acc, o) => acc + (Number(o.finalInr) || 0), 0);
  const totalCreditsIssued = paid.reduce((acc, o) => acc + (Number(o.credits) || 0), 0);
  return {
    totalRevenueInr,
    totalOrdersPaid: paid.length,
    totalCreditsIssued,
    recentOrders: orders.slice(0, 40),
    wallets: s.wallets || {},
    catalog: getCatalog({ includeInactive: true }),
  };
}
