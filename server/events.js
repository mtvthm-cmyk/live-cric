import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { db, persist, audit, UPLOAD_DIR } from './db.js';
import {
  ensureViewerId,
  findActiveEntitlement,
  grantAccess,
  revokeEntitlement,
  listEntitlements,
  createWatchToken,
  createGrantLink,
  redeemGrantLink,
  shortViewer,
} from './access.js';
import {
  getSnapshot,
  endEvent,
  notifyEventState,
  kickAllViewers,
  kickEntitlement,
  emergencyEndAll,
  getRoomViewers,
  resetRoom,
} from './studio.js';
import { randomHex, randomToken, baseUrl, nowIso } from './util.js';
import { requireAuth, requireMfa } from './auth.js';
import { paymentsConfigured, createPaymentLink, adminTransactions, paymentLinkClaim } from './payments.js';

const MAX_UPLOAD_MB = Math.max(5, Number(process.env.MAX_UPLOAD_MB) || 300);
const ALLOWED_MEDIA = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};

export function findBySlug(slug) {
  return Object.values(db.events).find((e) => e.slug === slug) || null;
}

function isPubliclyAvailable(ev) {
  return Boolean(ev && ev.enabled && !ev.archived && db.settings.publicAccessEnabled);
}

function eventStats(ev) {
  const ents = listEntitlements({ eventId: ev.id }).filter((e) => !e.revokedAt);
  const txns = Object.values(db.transactions).filter((t) => t.eventId === ev.id);
  const paid = txns.filter((t) => t.status === 'paid');
  const refunded = txns.filter((t) => t.status === 'refunded');
  const snap = getSnapshot(ev.id);
  const paidViewers = new Set(paid.map((t) => t.viewerId)).size;
  const revenue = paid.reduce((s, t) => s + t.amount, 0) - refunded.reduce((s, t) => s + t.amount, 0);
  return {
    connected: snap.connected,
    broadcasting: snap.broadcasting,
    hasStream: snap.hasStream,
    paidViewers,
    entitled: ents.length,
    successfulPayments: paid.length,
    pendingPayments: txns.filter((t) => t.status === 'created').length,
    refunds: refunded.length,
    revenue,
  };
}

function adminEventView(ev, req) {
  const base = baseUrl(req);
  const stats = eventStats(ev);
  return {
    id: ev.id,
    slug: ev.slug,
    title: ev.title,
    description: ev.description,
    startsAt: ev.startsAt,
    price: ev.price,
    currency: ev.currency,
    status: ev.status,
    enabled: ev.enabled,
    archived: ev.archived,
    createdAt: ev.createdAt,
    updatedAt: ev.updatedAt,
    endedAt: ev.endedAt || null,
    live: ev.live || {},
    stats,
    links: {
      event: `${base}/e/${ev.slug}`,
      checkout: `${base}/e/${ev.slug}?pay=1`,
    },
  };
}

function validateEventPayload(body, existing = null) {
  const out = {};
  const title = body.title !== undefined ? String(body.title).trim() : existing?.title;
  if (!title || title.length < 2 || title.length > 140) return { error: 'Title must be 2–140 characters.' };
  out.title = title;

  const description = body.description !== undefined ? String(body.description) : existing?.description || '';
  if (description.length > 5000) return { error: 'Description must be under 5000 characters.' };
  out.description = description;

  let startsAt = body.startsAt !== undefined ? body.startsAt : existing?.startsAt;
  if (!startsAt) return { error: 'Start date and time is required.' };
  const date = new Date(startsAt);
  if (Number.isNaN(date.getTime())) return { error: 'Start date and time is invalid.' };
  out.startsAt = date.toISOString();

  let price = body.price !== undefined ? body.price : existing?.price;
  price = Math.round(Number(price));
  if (!Number.isInteger(price) || price < 100 || price > 50000000) {
    return { error: 'Ticket price must be between ₹1 and ₹5,00,000.' };
  }
  out.price = price;
  return { data: out };
}

/* --------------------------------- admin -------------------------------- */

export const adminRouter = express.Router();

// Every admin route is owner-only and requires a fully MFA-verified session.
adminRouter.use(requireAuth, requireMfa);

adminRouter.get('/overview', (req, res) => {
  const events = Object.values(db.events);
  const txns = Object.values(db.transactions);
  const paid = txns.filter((t) => t.status === 'paid');
  const refunded = txns.filter((t) => t.status === 'refunded');
  const liveEvents = events.filter((e) => e.status === 'live' || e.status === 'paused');
  const totals = {
    totalEvents: events.filter((e) => !e.archived).length,
    liveEvents: liveEvents.length,
    connectedViewers: events.reduce((s, e) => s + getSnapshot(e.id).connected, 0),
    paidViewers: new Set(paid.map((t) => `${t.eventId}:${t.viewerId}`)).size,
    successfulPayments: paid.length,
    revenue: paid.reduce((s, t) => s + t.amount, 0) - refunded.reduce((s, t) => s + t.amount, 0),
    refunds: refunded.length,
    entitledViewers: Object.values(db.entitlements).filter((e) => !e.revokedAt).length,
  };
  res.json({
    totals,
    paymentsConfigured: paymentsConfigured(),
    settings: db.settings,
    events: events
      .filter((e) => !e.archived)
      .sort((a, b) => (a.startsAt < b.startsAt ? 1 : -1))
      .map((e) => adminEventView(e, req)),
    audit: db.audit.slice(0, 25),
    owner: { email: db.owner?.email, totpEnabled: Boolean(db.owner?.totpEnabled) },
    webhookConfigured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET),
  });
});

adminRouter.get('/events', (req, res) => {
  const includeArchived = req.query.archived === '1';
  const list = Object.values(db.events)
    .filter((e) => includeArchived || !e.archived)
    .sort((a, b) => (a.startsAt < b.startsAt ? 1 : -1))
    .map((e) => adminEventView(e, req));
  res.json({ events: list });
});

adminRouter.post('/events', (req, res) => {
  const { data, error } = validateEventPayload(req.body || {});
  if (error) return res.status(400).json({ error: 'VALIDATION', message: error });
  const now = nowIso();
  const ev = {
    id: randomHex(12),
    slug: randomToken(16),
    title: data.title,
    description: data.description,
    startsAt: data.startsAt,
    price: data.price,
    currency: 'INR',
    status: 'scheduled',
    enabled: true,
    archived: false,
    createdAt: now,
    updatedAt: now,
    endedAt: null,
    live: {},
  };
  db.events[ev.id] = ev;
  persist();
  audit('event.created', { eventId: ev.id, title: ev.title, price: ev.price }, req);
  res.status(201).json({ event: adminEventView(ev, req) });
});

adminRouter.get('/events/:id', (req, res) => {
  const ev = db.events[req.params.id];
  if (!ev) return res.status(404).json({ error: 'NOT_FOUND' });
  res.json({ event: adminEventView(ev, req) });
});

adminRouter.put('/events/:id', (req, res) => {
  const ev = db.events[req.params.id];
  if (!ev) return res.status(404).json({ error: 'NOT_FOUND' });
  const { data, error } = validateEventPayload(req.body || {}, ev);
  if (error) return res.status(400).json({ error: 'VALIDATION', message: error });
  Object.assign(ev, data, { updatedAt: nowIso() });
  persist();
  audit('event.updated', { eventId: ev.id }, req);
  res.json({ event: adminEventView(ev, req) });
});

adminRouter.delete('/events/:id', (req, res) => {
  const ev = db.events[req.params.id];
  if (!ev) return res.status(404).json({ error: 'NOT_FOUND' });
  if (ev.status === 'live' || ev.status === 'paused') endEvent(ev.id, 'event-deleted', 'owner');
  kickAllViewers(ev.id, 'deleted');
  for (const ent of Object.values(db.entitlements)) if (ent.eventId === ev.id) delete db.entitlements[ent.id];
  for (const link of Object.values(db.grantLinks)) if (link.eventId === ev.id) delete db.grantLinks[link.token];
  for (const [id, media] of Object.entries(db.media)) {
    if (media.eventId === ev.id) {
      try {
        fs.unlinkSync(path.join(UPLOAD_DIR, media.file));
      } catch {
        /* file already gone */
      }
      delete db.media[id];
    }
  }
  delete db.events[ev.id];
  persist();
  audit('event.deleted', { eventId: ev.id, title: ev.title }, req);
  res.json({ ok: true });
});

adminRouter.post('/events/:id/action', (req, res) => {
  const ev = db.events[req.params.id];
  if (!ev) return res.status(404).json({ error: 'NOT_FOUND' });
  const action = String(req.body?.action || '');
  const now = nowIso();

  switch (action) {
    case 'enable':
      ev.enabled = true;
      ev.updatedAt = now;
      persist();
      audit('event.enabled', { eventId: ev.id }, req);
      break;
    case 'disable':
      if (ev.status === 'live' || ev.status === 'paused') endEvent(ev.id, 'disabled', 'owner');
      ev.enabled = false;
      ev.updatedAt = now;
      persist();
      kickAllViewers(ev.id, 'disabled');
      resetRoom(ev.id);
      audit('event.disabled', { eventId: ev.id }, req);
      break;
    case 'archive':
      if (ev.status === 'live' || ev.status === 'paused') endEvent(ev.id, 'archived', 'owner');
      ev.archived = true;
      ev.enabled = false;
      ev.updatedAt = now;
      persist();
      kickAllViewers(ev.id, 'archived');
      audit('event.archived', { eventId: ev.id }, req);
      break;
    case 'unarchive':
      ev.archived = false;
      ev.enabled = true;
      ev.updatedAt = now;
      persist();
      audit('event.unarchived', { eventId: ev.id }, req);
      break;
    case 'start':
      if (ev.status === 'ended') return res.status(409).json({ error: 'ENDED', message: 'Reset the event to scheduled before starting again.' });
      ev.status = 'live';
      ev.live = { ...(ev.live || {}), startedAt: ev.live?.startedAt || now, lastLiveAt: now };
      delete ev.live.pausedAt;
      ev.updatedAt = now;
      persist();
      notifyEventState(ev.id);
      audit('broadcast.started', { eventId: ev.id }, req);
      break;
    case 'pause':
      if (ev.status !== 'live') return res.status(409).json({ error: 'NOT_LIVE', message: 'Only a live broadcast can be paused.' });
      ev.status = 'paused';
      ev.live = { ...(ev.live || {}), pausedAt: now };
      ev.updatedAt = now;
      persist();
      notifyEventState(ev.id, 'owner-paused');
      audit('broadcast.paused', { eventId: ev.id }, req);
      break;
    case 'resume':
      if (ev.status !== 'paused') return res.status(409).json({ error: 'NOT_PAUSED', message: 'Event is not paused.' });
      ev.status = 'live';
      ev.live = { ...(ev.live || {}), resumedAt: now };
      delete ev.live.pausedAt;
      ev.updatedAt = now;
      persist();
      notifyEventState(ev.id);
      audit('broadcast.resumed', { eventId: ev.id }, req);
      break;
    case 'schedule':
      ev.status = 'scheduled';
      ev.endedAt = null;
      ev.live = {};
      ev.updatedAt = now;
      persist();
      audit('event.scheduled', { eventId: ev.id }, req);
      break;
    case 'end':
    case 'shutdown':
      endEvent(ev.id, action === 'shutdown' ? 'emergency-shutdown' : 'owner-ended', 'owner');
      kickAllViewers(ev.id, action === 'shutdown' ? 'shutdown' : 'ended');
      break;
    default:
      return res.status(400).json({ error: 'UNKNOWN_ACTION' });
  }
  res.json({ event: adminEventView(db.events[req.params.id] || ev, req) });
});

adminRouter.post('/events/:id/grant-link', (req, res) => {
  const ev = db.events[req.params.id];
  if (!ev) return res.status(404).json({ error: 'NOT_FOUND' });
  const link = createGrantLink(ev.id);
  audit('grant_link.created', { eventId: ev.id }, req);
  res.json({
    token: link.token,
    url: `${baseUrl(req)}/e/${ev.slug}/grant/${link.token}`,
    expiresAt: link.expiresAt,
  });
});

adminRouter.get('/events/:id/audience', (req, res) => {
  const ev = db.events[req.params.id];
  if (!ev) return res.status(404).json({ error: 'NOT_FOUND' });
  const ents = listEntitlements({ eventId: ev.id });
  const txns = Object.values(db.transactions)
    .filter((t) => t.eventId === ev.id)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const connected = getRoomViewers(ev.id).map((v) => ({
    ...v,
    label: v.preview ? 'Admin preview' : shortViewer(v.viewerId),
  }));
  res.json({
    stats: eventStats(ev),
    connected,
    entitlements: ents.map((e) => {
      const viewer = Object.values(db.entitlements).filter((x) => x.eventId === ev.id && x.viewerId === e.viewerId && !x.revokedAt);
      return {
        id: e.id,
        label: shortViewer(e.viewerId),
        viewerId: e.viewerId,
        source: e.source,
        createdAt: e.createdAt,
        revokedAt: e.revokedAt,
        note: e.note,
        transactionId: e.transactionId,
        grantLink: e.source === 'grant-link',
        duplicate: viewer.length > 1,
      };
    }),
    transactions: txns,
  });
});

adminRouter.post('/entitlements/:id/revoke', (req, res) => {
  const ent = db.entitlements[req.params.id];
  if (!ent) return res.status(404).json({ error: 'NOT_FOUND' });
  revokeEntitlement(ent.id, 'revoked-by-owner');
  kickEntitlement(ent.eventId, ent.id, 'revoked-by-owner');
  audit('entitlement.revoked', { entitlementId: ent.id, eventId: ent.eventId }, req);
  res.json({ ok: true });
});

adminRouter.post('/events/:id/payment-link', (req, res, next) => {
  createPaymentLink(req, res).catch(next);
});

adminRouter.get('/transactions', adminTransactions);

adminRouter.get('/media', (req, res) => {
  const eventId = String(req.query.eventId || '');
  const list = Object.values(db.media)
    .filter((m) => !eventId || !m.eventId || m.eventId === eventId)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  res.json({ media: list.map((m) => ({ ...m, url: `/api/admin/media/${m.id}/file` })) });
});

adminRouter.post('/media', express.raw({ type: () => true, limit: `${MAX_UPLOAD_MB}mb` }), (req, res) => {
  if (!req.session || !db.owner) return res.status(401).json({ error: 'UNAUTHORIZED' });
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = ALLOWED_MEDIA[contentType];
  if (!ext) {
    return res.status(415).json({ error: 'UNSUPPORTED_TYPE', message: 'Upload PNG, JPG, WEBP, GIF, MP4, WEBM or MOV files.' });
  }
  const body = req.body;
  if (!Buffer.isBuffer(body) || body.length === 0) return res.status(400).json({ error: 'EMPTY_FILE' });
  if (body.length > MAX_UPLOAD_MB * 1024 * 1024) return res.status(413).json({ error: 'TOO_LARGE' });
  const id = randomHex(10);
  const file = `${id}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, file), body);
  const rawName = String(req.query.name || 'upload').slice(0, 120).replace(/[^\w.\- ()]/g, '_');
  const media = {
    id,
    eventId: req.query.eventId ? String(req.query.eventId) : null,
    name: rawName,
    kind: contentType.startsWith('video') ? 'video' : 'image',
    mime: contentType,
    size: body.length,
    file,
    createdAt: nowIso(),
  };
  db.media[id] = media;
  persist();
  audit('media.uploaded', { mediaId: id, name: rawName, size: body.length }, req);
  res.status(201).json({ media: { ...media, url: `/api/admin/media/${id}/file` } });
});

adminRouter.get('/media/:id/file', (req, res) => {
  const media = db.media[req.params.id];
  if (!media) return res.status(404).json({ error: 'NOT_FOUND' });
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(path.join(UPLOAD_DIR, media.file));
});

adminRouter.delete('/media/:id', (req, res) => {
  const media = db.media[req.params.id];
  if (!media) return res.status(404).json({ error: 'NOT_FOUND' });
  try {
    fs.unlinkSync(path.join(UPLOAD_DIR, media.file));
  } catch {
    /* ignore */
  }
  delete db.media[media.id];
  persist();
  audit('media.deleted', { mediaId: media.id }, req);
  res.json({ ok: true });
});

adminRouter.get('/settings', (req, res) => {
  res.json({
    settings: db.settings,
    payment: {
      configured: paymentsConfigured(),
      keyId: process.env.RAZORPAY_KEY_ID ? process.env.RAZORPAY_KEY_ID : null,
      webhookConfigured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET),
    },
    owner: { email: db.owner?.email, totpEnabled: Boolean(db.owner?.totpEnabled) },
  });
});

adminRouter.put('/settings', (req, res) => {
  const body = req.body || {};
  const s = db.settings;
  if (body.platformName !== undefined) {
    const name = String(body.platformName).trim();
    if (name.length < 2 || name.length > 48) return res.status(400).json({ error: 'VALIDATION', message: 'Platform name must be 2–48 characters.' });
    s.platformName = name;
  }
  if (body.tagline !== undefined) s.tagline = String(body.tagline).slice(0, 140);
  if (body.supportNote !== undefined) s.supportNote = String(body.supportNote).slice(0, 400);
  if (body.publicAccessEnabled !== undefined) {
    s.publicAccessEnabled = Boolean(body.publicAccessEnabled);
    if (!s.publicAccessEnabled) {
      for (const ev of Object.values(db.events)) kickAllViewers(ev.id, 'public-access-disabled');
    }
  }
  if (body.allowPrepay !== undefined) s.allowPrepay = Boolean(body.allowPrepay);
  if (body.defaultPrice !== undefined) {
    const p = Math.round(Number(body.defaultPrice));
    if (!Number.isInteger(p) || p < 100 || p > 50000000) return res.status(400).json({ error: 'VALIDATION', message: 'Default price must be between ₹1 and ₹5,00,000.' });
    s.defaultPrice = p;
  }
  persist();
  audit('settings.updated', { keys: Object.keys(body) }, req);
  res.json({ settings: db.settings });
});

adminRouter.post('/shutdown', (req, res) => {
  const scope = String(req.body?.scope || 'all');
  if (scope === 'all') {
    emergencyEndAll();
    audit('emergency_shutdown.all', {}, req);
  } else {
    const ev = db.events[scope];
    if (!ev) return res.status(404).json({ error: 'NOT_FOUND' });
    endEvent(ev.id, 'emergency-shutdown', 'owner');
    kickAllViewers(ev.id, 'emergency-shutdown');
    audit('emergency_shutdown.event', { eventId: ev.id }, req);
  }
  res.json({ ok: true });
});

adminRouter.get('/audit', (req, res) => {
  res.json({ audit: db.audit.slice(0, 200) });
});

/* --------------------------------- public ------------------------------- */

export const publicRouter = express.Router();

function publicView(req, res, ev) {
  const vid = ensureViewerId(req, res);
  const ent = findActiveEntitlement(ev.id, vid);
  const snap = getSnapshot(ev.id);
  return {
    slug: ev.slug,
    title: ev.title,
    description: ev.description,
    startsAt: ev.startsAt,
    price: ev.price,
    currency: ev.currency,
    status: ev.status,
    endedAt: ev.endedAt || null,
    hasAccess: Boolean(ent),
    viewerCount: snap.connected,
    serverTime: Date.now(),
    paymentsConfigured: paymentsConfigured(),
    platformName: db.settings.platformName,
    supportNote: db.settings.supportNote,
    allowPrepay: db.settings.allowPrepay,
    broadcastAvailable: Boolean(snap.hasStream || ev.status === 'live'),
  };
}

publicRouter.get('/config', (req, res) => {
  res.json({
    platformName: db.settings.platformName,
    tagline: db.settings.tagline,
    publicAccessEnabled: db.settings.publicAccessEnabled,
    paymentsConfigured: paymentsConfigured(),
  });
});

publicRouter.get('/events/:slug', (req, res) => {
  const ev = findBySlug(req.params.slug);
  if (!isPubliclyAvailable(ev)) return res.status(404).json({ error: 'NOT_AVAILABLE' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ event: publicView(req, res, ev) });
});

publicRouter.get('/events/:slug/count', (req, res) => {
  const ev = findBySlug(req.params.slug);
  if (!isPubliclyAvailable(ev)) return res.status(404).json({ error: 'NOT_AVAILABLE' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ viewerCount: getSnapshot(ev.id).connected });
});

publicRouter.get('/events/:slug/watch-token', (req, res) => {
  const ev = findBySlug(req.params.slug);
  if (!isPubliclyAvailable(ev)) return res.status(404).json({ error: 'NOT_AVAILABLE' });
  const vid = ensureViewerId(req, res);
  const ent = findActiveEntitlement(ev.id, vid);
  if (!ent) return res.status(403).json({ error: 'PAYMENT_REQUIRED' });
  if (ev.status === 'ended') return res.status(409).json({ error: 'EVENT_ENDED' });
  if (ev.status === 'scheduled') return res.status(409).json({ error: 'NOT_STARTED' });
  const token = createWatchToken(ev.id, vid, ent.id);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ token, state: ev.status, quality: getSnapshot(ev.id).renditions });
});

function grantLinkRedeem(req, res) {
  const ev = findBySlug(req.params.slug);
  if (!ev || ev.disabled || ev.archived) return res.redirect('/');
  const vid = ensureViewerId(req, res);
  const result = redeemGrantLink(req.params.token, vid);
  if (result.error) {
    return res.redirect(`/e/${ev.slug}?grant=${result.error.toLowerCase()}`);
  }
  audit('grant_link.redeemed', { eventId: ev.id, entitlementId: result.entitlement.id });
  res.redirect(`/e/${ev.slug}?granted=1`);
}

// API variant (used by the viewer page) and the shareable site link the owner copies.
publicRouter.get('/events/:slug/grant/:token', grantLinkRedeem);

export function registerSiteRoutes(app) {
  app.get('/e/:slug/grant/:token', grantLinkRedeem);
  app.get('/e/:slug/claim', paymentLinkClaim);
}

export { grantAccess };
