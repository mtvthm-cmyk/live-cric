import crypto from 'node:crypto';
import express from 'express';
import { db, persist, audit } from './db.js';
import { ensureViewerId, findActiveEntitlement, grantAccess, revokeEntitlement } from './access.js';
import { baseUrl, safeEqual } from './util.js';
import { findBySlug } from './events.js';

const RZP_API = 'https://api.razorpay.com/v1';

export function razorpayKeys() {
  return {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
  };
}

export function paymentsConfigured() {
  const { keyId, keySecret } = razorpayKeys();
  return Boolean(keyId && keySecret);
}

function hmacHex(data, secret, algo = 'sha256') {
  return crypto.createHmac(algo, secret).update(data).digest('hex');
}

async function rz(pathname, { method = 'GET', body } = {}) {
  const { keyId, keySecret } = razorpayKeys();
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const res = await fetch(`${RZP_API}${pathname}`, {
    method,
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json };
}

function safeDb() {
  if (!db.paymentLinks) db.paymentLinks = {};
  return db;
}

/* ----------------------------- admin: payment link ----------------------- */

export async function createPaymentLink(req, res) {
  if (!paymentsConfigured()) {
    return res.status(503).json({
      error: 'PAYMENTS_NOT_CONFIGURED',
      message: 'Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to enable Razorpay payment links.',
    });
  }
  const ev = db.events[req.params.id];
  if (!ev) return res.status(404).json({ error: 'NOT_FOUND' });
  const amount = Number.isInteger(req.body?.amount) && req.body.amount >= 100 ? req.body.amount : ev.price;
  if (amount < 100) return res.status(400).json({ error: 'BAD_AMOUNT', message: 'Razorpay requires at least ₹1.' });

  const referenceId = `ev_${ev.id.slice(0, 10)}_${Date.now().toString(36)}`;
  const callbackUrl = `${baseUrl(req)}/e/${ev.slug}/claim`;
  const result = await rz('/payment_links', {
    method: 'POST',
    body: {
      amount,
      currency: ev.currency || 'INR',
      accept_partial: false,
      description: `Ticket — ${ev.title}`.slice(0, 200),
      reference_id: referenceId,
      callback_url: callbackUrl,
      callback_method: 'get',
      reminder_enable: false,
      notes: { eventId: ev.id, eventSlug: ev.slug, txnId: req.body?.txnId || '' },
    },
  });
  if (!result.ok || !result.json?.id) {
    audit('payment_link.create_failed', { eventId: ev.id, status: result.status }, req);
    return res.status(502).json({
      error: 'PROVIDER_ERROR',
      message: result.json?.error?.description || 'Razorpay rejected the payment link request.',
    });
  }
  const link = {
    linkId: result.json.id,
    referenceId,
    eventId: ev.id,
    amount,
    currency: ev.currency || 'INR',
    shortUrl: result.json.short_url,
    createdAt: new Date().toISOString(),
    claimedBy: null,
  };
  safeDb().paymentLinks[link.linkId] = link;
  persist();
  audit('payment_link.created', { eventId: ev.id, linkId: link.linkId, amount }, req);
  res.json({ link });
}

/* ------------------------------ public: order ---------------------------- */

export async function createOrder(req, res) {
  if (!paymentsConfigured()) {
    return res.status(503).json({
      error: 'PAYMENTS_NOT_CONFIGURED',
      message: 'Online payments are not enabled on this platform yet.',
    });
  }
  const ev = findBySlug(req.params.slug);
  if (!ev || !ev.enabled || ev.archived || !db.settings.publicAccessEnabled) {
    return res.status(404).json({ error: 'NOT_AVAILABLE' });
  }
  if (ev.status === 'ended') return res.status(409).json({ error: 'EVENT_ENDED', message: 'This event has ended.' });
  if (ev.price < 100) return res.status(409).json({ error: 'BAD_PRICE', message: 'This event has no payable ticket price.' });

  const vid = ensureViewerId(req, res);
  if (findActiveEntitlement(ev.id, vid)) return res.status(409).json({ error: 'ALREADY_HAS_ACCESS' });

  const receipt = `ev${ev.id.slice(0, 10)}${Date.now().toString(36)}`.slice(0, 40);
  const result = await rz('/orders', {
    method: 'POST',
    body: {
      amount: ev.price,
      currency: ev.currency || 'INR',
      receipt,
      notes: { eventId: ev.id, eventSlug: ev.slug, viewerRef: vid.slice(0, 12) },
    },
  });
  if (!result.ok || !result.json?.id) {
    audit('payment.order_failed', { eventId: ev.id, status: result.status }, req);
    return res.status(502).json({
      error: 'PROVIDER_ERROR',
      message: result.json?.error?.description || 'Could not start the payment with Razorpay.',
    });
  }
  const txn = {
    id: `TXN-${crypto.randomBytes(5).toString('hex').toUpperCase()}`,
    eventId: ev.id,
    eventTitle: ev.title,
    viewerId: vid,
    amount: ev.price,
    currency: ev.currency || 'INR',
    provider: 'razorpay',
    orderId: result.json.id,
    paymentId: null,
    method: null,
    status: 'created',
    createdAt: new Date().toISOString(),
  };
  db.transactions[txn.id] = txn;
  persist();
  audit('payment.order_created', { eventId: ev.id, txnId: txn.id, amount: txn.amount }, req);
  res.json({
    orderId: result.json.id,
    amount: txn.amount,
    currency: txn.currency,
    keyId: razorpayKeys().keyId,
    txnId: txn.id,
    event: { slug: ev.slug, title: ev.title },
    platformName: db.settings.platformName,
  });
}

/* ----------------------------- public: verify ---------------------------- */

export async function verifyPayment(req, res) {
  if (!paymentsConfigured()) return res.status(503).json({ error: 'PAYMENTS_NOT_CONFIGURED' });
  const orderId = String(req.body?.razorpay_order_id || '');
  const paymentId = String(req.body?.razorpay_payment_id || '');
  const signature = String(req.body?.razorpay_signature || '');
  if (!orderId || !paymentId || !signature) return res.status(400).json({ error: 'BAD_REQUEST' });

  const txn = Object.values(db.transactions).find((t) => t.orderId === orderId);
  if (!txn) return res.status(404).json({ error: 'UNKNOWN_ORDER' });

  const expected = hmacHex(`${orderId}|${paymentId}`, razorpayKeys().keySecret);
  if (!safeEqual(signature.toLowerCase(), expected.toLowerCase())) {
    audit('payment.signature_invalid', { txnId: txn.id, orderId }, req);
    return res.status(400).json({ error: 'PAYMENT_SIGNATURE_INVALID', message: 'Payment signature verification failed.' });
  }

  const vid = ensureViewerId(req, res);

  if (txn.status === 'paid') {
    if (!findActiveEntitlement(txn.eventId, vid)) {
      grantAccess({ eventId: txn.eventId, viewerId: vid, source: 'payment', transactionId: txn.id });
    }
    return res.json({ ok: true, hasAccess: true, alreadyRecorded: true });
  }

  // Confirm with Razorpay that the payment actually captured the right amount.
  const payment = await rz(`/payments/${encodeURIComponent(paymentId)}`);
  if (!payment.ok || !payment.json) {
    return res.status(502).json({ error: 'PROVIDER_ERROR', message: 'Could not confirm the payment with Razorpay.' });
  }
  const status = payment.json.status;
  if (status === 'authorized') {
    const capture = await rz(`/payments/${encodeURIComponent(paymentId)}/capture`, {
      method: 'POST',
      body: { amount: txn.amount, currency: txn.currency },
    });
    if (!capture.ok) {
      audit('payment.capture_failed', { txnId: txn.id, paymentId }, req);
      return res.status(402).json({ error: 'PAYMENT_NOT_CAPTURED', message: 'Payment could not be captured.' });
    }
  } else if (status !== 'captured') {
    audit('payment.not_captured', { txnId: txn.id, paymentId, status }, req);
    return res.status(402).json({ error: 'PAYMENT_NOT_CAPTURED', message: `Payment status is ${status}.` });
  }

  if (payment.json.order_id && payment.json.order_id !== txn.orderId) {
    return res.status(400).json({ error: 'ORDER_MISMATCH' });
  }
  if (Number(payment.json.amount) < txn.amount) {
    audit('payment.amount_mismatch', { txnId: txn.id, paid: payment.json.amount, expected: txn.amount }, req);
    return res.status(400).json({ error: 'AMOUNT_MISMATCH', message: 'Paid amount does not match the ticket price.' });
  }

  txn.status = 'paid';
  txn.paymentId = paymentId;
  txn.method = payment.json.method || null;
  txn.paidAt = new Date().toISOString();
  txn.verifiedVia = 'client-verify';
  if (txn.viewerId !== vid) txn.viewerId = vid;
  const ent = grantAccess({ eventId: txn.eventId, viewerId: vid, source: 'payment', transactionId: txn.id });
  persist();
  audit('payment.captured', { txnId: txn.id, eventId: txn.eventId, amount: txn.amount, method: txn.method }, req);
  res.json({ ok: true, hasAccess: true, entitlementId: ent.id });
}

/* -------------------------------- webhook -------------------------------- */

export async function razorpayWebhook(req, res) {
  const webhookSecret = razorpayKeys().webhookSecret;
  if (!webhookSecret) return res.status(503).json({ error: 'WEBHOOK_NOT_CONFIGURED' });
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || ''));
  const signature = String(req.headers['x-razorpay-signature'] || '');
  const expected = hmacHex(rawBody, webhookSecret);
  if (!signature || !safeEqual(signature.toLowerCase(), expected.toLowerCase())) {
    return res.status(400).json({ error: 'INVALID_SIGNATURE' });
  }
  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'BAD_JSON' });
  }
  const event = payload?.event;
  audit('webhook.razorpay', { event: event || 'unknown' });

  try {
    if (event === 'payment.captured' || event === 'payment.authorized') {
      const entity = payload.payload?.payment?.entity;
      if (entity?.order_id) {
        const txn = Object.values(db.transactions).find((t) => t.orderId === entity.order_id);
        if (txn && txn.status !== 'paid') {
          txn.status = 'paid';
          txn.paymentId = entity.id;
          txn.method = entity.method || null;
          txn.paidAt = new Date().toISOString();
          txn.verifiedVia = 'webhook';
          if (txn.viewerId) grantAccess({ eventId: txn.eventId, viewerId: txn.viewerId, source: 'payment', transactionId: txn.id });
          persist();
          audit('payment.captured_webhook', { txnId: txn.id, eventId: txn.eventId });
        }
      }
    } else if (event === 'payment.failed') {
      const entity = payload.payload?.payment?.entity;
      if (entity?.order_id) {
        const txn = Object.values(db.transactions).find((t) => t.orderId === entity.order_id);
        if (txn && txn.status === 'created') {
          txn.status = 'failed';
          txn.failureReason = entity.error_description || entity.error_code || 'failed';
          persist();
        }
      }
    } else if (event === 'refund.created' || event === 'refund.processed') {
      const entity = payload.payload?.refund?.entity;
      const paymentId = entity?.payment_id;
      const txn = Object.values(db.transactions).find((t) => t.paymentId === paymentId);
      if (txn) {
        txn.status = 'refunded';
        txn.refundedAt = new Date().toISOString();
        for (const ent of Object.values(db.entitlements)) {
          if (ent.transactionId === txn.id && !ent.revokedAt) revokeEntitlement(ent.id, 'refunded');
        }
        persist();
      }
    } else if (event === 'payment_link.paid') {
      const linkId = payload.payload?.payment_link?.entity?.id;
      const link = safeDb().paymentLinks[linkId];
      if (link) {
        link.paidAt = link.paidAt || new Date().toISOString();
        link.paymentId = payload.payload?.payment?.entity?.id || link.paymentId || null;
        persist();
        audit('payment_link.paid', { linkId, eventId: link.eventId });
      }
    }
  } catch (err) {
    audit('webhook.error', { message: String(err?.message || err) });
  }
  res.json({ ok: true });
}

/* --------------------------- payment link claim -------------------------- */

export function paymentLinkClaim(req, res) {
  const slug = String(req.params.slug || '');
  const ev = findBySlug(slug);
  const linkId = String(req.query.razorpay_payment_link_id || '');
  const refId = String(req.query.razorpay_payment_link_reference_id || '');
  const status = String(req.query.razorpay_payment_link_status || '');
  const signature = String(req.query.razorpay_signature || '');
  if (!ev) return res.redirect('/');
  if (!paymentsConfigured()) return res.redirect(`/e/${slug}?claim=unavailable`);
  const link = safeDb().paymentLinks[linkId];
  if (!link || link.eventId !== ev.id) {
    audit('payment_link.claim_unknown', { linkId }, req);
    return res.redirect(`/e/${slug}?claim=invalid`);
  }
  const expected = hmacHex(`${linkId}|${refId}|${status}`, razorpayKeys().keySecret);
  if (!signature || !safeEqual(signature.toLowerCase(), expected.toLowerCase())) {
    audit('payment_link.claim_bad_signature', { linkId }, req);
    return res.redirect(`/e/${slug}?claim=invalid`);
  }
  if (status !== 'paid') return res.redirect(`/e/${slug}?claim=failed`);
  const vid = ensureViewerId(req, res);
  if (!findActiveEntitlement(ev.id, vid)) {
    grantAccess({ eventId: ev.id, viewerId: vid, source: 'payment-link', note: `Razorpay link ${linkId}` });
  }
  link.claimedBy = vid;
  link.claimedAt = new Date().toISOString();
  persist();
  audit('payment_link.claimed', { linkId, eventId: ev.id });
  res.redirect(`/e/${slug}?claimed=1`);
}

/* ------------------------------- admin: txns ----------------------------- */

export function adminTransactions(req, res) {
  const eventId = String(req.query.eventId || '');
  const list = Object.values(db.transactions)
    .filter((t) => !eventId || t.eventId === eventId)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const paid = list.filter((t) => t.status === 'paid');
  const refunded = list.filter((t) => t.status === 'refunded');
  res.json({
    transactions: list.slice(0, 500),
    summary: {
      successfulPayments: paid.length,
      revenue: paid.reduce((s, t) => s + t.amount, 0) - refunded.reduce((s, t) => s + t.amount, 0),
      refunds: refunded.length,
      created: list.filter((t) => t.status === 'created').length,
      failed: list.filter((t) => t.status === 'failed').length,
    },
  });
}

export const paymentsHelpers = { razorpayKeys, paymentsConfigured };
export { express };
