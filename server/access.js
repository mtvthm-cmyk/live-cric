import crypto from 'node:crypto';
import { db, persist } from './db.js';
import { DATA_DIR } from './db.js';
import { getAppSecret, randomHex, randomToken, signToken, verifyToken, parseCookies } from './util.js';

const VIEWER_COOKIE = 'vid';
const VIEWER_COOKIE_MAX_AGE = 60 * 60 * 24 * 60; // 60 days

export function isSecureRequest(req) {
  return Boolean(req.secure) || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

export function cookieHeader(req, name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path || '/'}`];
  if (options.httpOnly !== false) parts.push('HttpOnly');
  parts.push(`SameSite=${options.sameSite || 'Lax'}`);
  if (options.maxAge != null) parts.push(`Max-Age=${options.maxAge}`);
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

export function appendCookie(res, cookie) {
  const prev = res.getHeader('Set-Cookie');
  const list = prev ? (Array.isArray(prev) ? prev : [String(prev)]) : [];
  list.push(cookie);
  res.setHeader('Set-Cookie', list);
}

/** Returns the stable per-browser viewer id, setting the cookie when needed. */
export function ensureViewerId(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  let vid = cookies[VIEWER_COOKIE];
  if (!vid || !/^[a-f0-9]{24,64}$/.test(vid)) {
    vid = randomHex(16);
    appendCookie(res, cookieHeader(req, VIEWER_COOKIE, vid, { sameSite: 'Lax', maxAge: VIEWER_COOKIE_MAX_AGE }));
  }
  req.viewerId = vid;
  return vid;
}

export function peekViewerId(req) {
  const cookies = parseCookies(req.headers.cookie);
  const vid = cookies[VIEWER_COOKIE];
  return vid && /^[a-f0-9]{24,64}$/.test(vid) ? vid : null;
}

export function shortViewer(vid) {
  if (!vid) return 'unknown';
  return `V-${vid.slice(0, 6).toUpperCase()}`;
}

export function findActiveEntitlement(eventId, viewerId) {
  if (!viewerId) return null;
  for (const ent of Object.values(db.entitlements)) {
    if (ent.eventId === eventId && ent.viewerId === viewerId && !ent.revokedAt) return ent;
  }
  return null;
}

export function grantAccess({ eventId, viewerId, source, transactionId = null, note = '' }) {
  const existing = findActiveEntitlement(eventId, viewerId);
  if (existing && source !== 'payment') return existing;
  const ent = {
    id: randomHex(10),
    eventId,
    viewerId,
    source,
    transactionId,
    note: String(note || '').slice(0, 200),
    createdAt: new Date().toISOString(),
    revokedAt: null,
  };
  db.entitlements[ent.id] = ent;
  persist();
  return ent;
}

export function revokeEntitlement(entId, reason = 'revoked') {
  const ent = db.entitlements[entId];
  if (!ent || ent.revokedAt) return ent || null;
  ent.revokedAt = new Date().toISOString();
  ent.revokeReason = reason;
  persist();
  return ent;
}

export function listEntitlements(filter = {}) {
  return Object.values(db.entitlements)
    .filter((e) => (!filter.eventId || e.eventId === filter.eventId))
    .filter((e) => (!filter.viewerId || e.viewerId === filter.viewerId))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

export function createWatchToken(eventId, viewerId, entitlementId, ttlMs = 6 * 60 * 60 * 1000) {
  return signToken(
    { purpose: 'watch', eid: eventId, vid: viewerId, ent: entitlementId, exp: Date.now() + ttlMs },
    getAppSecret(DATA_DIR),
  );
}

export function verifyWatchToken(token) {
  const payload = verifyToken(token, getAppSecret(DATA_DIR));
  if (!payload || payload.purpose !== 'watch') return null;
  if (!payload.exp || payload.exp < Date.now()) return null;
  return payload;
}

export function createGrantLink(eventId, expiresInMs = 7 * 24 * 60 * 60 * 1000) {
  const link = {
    token: randomToken(24),
    eventId,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    redeemedBy: null,
    redeemedAt: null,
  };
  db.grantLinks[link.token] = link;
  persist();
  return link;
}

export function redeemGrantLink(token, viewerId) {
  const link = db.grantLinks[token];
  if (!link) return { error: 'INVALID' };
  if (link.redeemedBy) return { error: 'ALREADY_USED' };
  if (new Date(link.expiresAt).getTime() < Date.now()) return { error: 'EXPIRED' };
  const ent = grantAccess({ eventId: link.eventId, viewerId, source: 'grant-link', note: 'Complimentary access link' });
  link.redeemedBy = viewerId;
  link.redeemedAt = new Date().toISOString();
  persist();
  return { entitlement: ent, eventId: link.eventId };
}

export function newId(bytes = 12) {
  return crypto.randomBytes(bytes).toString('hex');
}
