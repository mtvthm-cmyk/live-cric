import crypto from 'node:crypto';
import express from 'express';
import QRCode from 'qrcode';
import { db, persist, audit, DATA_DIR } from './db.js';
import {
  getAppSecret,
  randomToken,
  sha256,
  safeEqual,
  signToken,
  verifyToken,
  parseCookies,
  clientIp,
  nowIso,
} from './util.js';
import { appendCookie, cookieHeader } from './access.js';

const SESSION_COOKIE = 'adm_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

/* ------------------------------ passwords ------------------------------ */

export function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 12) return 'Password must be at least 12 characters.';
  if (pw.length > 200) return 'Password is too long.';
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (classes < 3) return 'Use at least three of: lowercase letters, uppercase letters, numbers, symbols.';
  return null;
}

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(pw, stored) {
  try {
    const [scheme, N, r, p, saltHex, hashHex] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const derived = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), Buffer.from(hashHex, 'hex').length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
    });
    const expected = Buffer.from(hashHex, 'hex');
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/* --------------------------- TOTP (RFC 6238) --------------------------- */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totpAt(secretB32, step) {
  const key = base32Decode(secretB32);
  const counter = Math.floor(step);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const mac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const code =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

export function verifyTotp(secretB32, code, window = 1) {
  const clean = String(code || '').replace(/\s|-/g, '');
  if (!/^\d{6}$/.test(clean)) return false;
  const step = Math.floor(Date.now() / 30000);
  for (let i = -window; i <= window; i += 1) {
    if (safeEqual(totpAt(secretB32, step + i), clean)) return true;
  }
  return false;
}

function totpKey() {
  return crypto.scryptSync(getAppSecret(DATA_DIR), 'totp-secret-v1', 32);
}

export function encryptTotpSecret(secret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', totpKey(), iv);
  const ct = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}.${cipher.getAuthTag().toString('hex')}.${ct.toString('hex')}`;
}

export function decryptTotpSecret(blob) {
  try {
    const [ivHex, tagHex, ctHex] = String(blob).split('.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', totpKey(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function generateRecoveryCodes() {
  const codes = [];
  for (let i = 0; i < 8; i += 1) {
    const raw = base32Encode(crypto.randomBytes(5)).slice(0, 10);
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return codes.map((code) => ({ code, hash: sha256(code.replace(/-/g, '')) }));
}

export function consumeRecoveryCode(code) {
  if (!db.owner?.recoveryCodes) return false;
  const hash = sha256(String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''));
  const match = db.owner.recoveryCodes.find((c) => !c.used && safeEqual(c.hash, hash));
  if (!match) return false;
  match.used = true;
  persist();
  return true;
}

/* ------------------------------- sessions ------------------------------ */

function pruneSessions() {
  const now = Date.now();
  for (const [sid, s] of Object.entries(db.sessions)) {
    if (now - s.createdAt > SESSION_TTL_MS || now - s.lastSeen > SESSION_IDLE_MS) delete db.sessions[sid];
  }
}

function createSession(req, res, mfaVerified) {
  const token = randomToken(32);
  const sid = sha256(token);
  db.sessions[sid] = {
    id: sid,
    csrf: randomToken(18),
    mfa: Boolean(mfaVerified),
    createdAt: Date.now(),
    lastSeen: Date.now(),
    ip: clientIp(req),
    ua: String(req.headers['user-agent'] || '').slice(0, 180),
  };
  pruneSessions();
  persist();
  appendCookie(
    res,
    cookieHeader(req, SESSION_COOKIE, token, { sameSite: 'Strict', maxAge: Math.floor(SESSION_TTL_MS / 1000) }),
  );
  return { sid, session: db.sessions[sid], token };
}

function revokeOtherSessions(keepSid) {
  for (const sid of Object.keys(db.sessions)) if (sid !== keepSid) delete db.sessions[sid];
  persist();
}

export function loadSession(req, _res, next) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (token) {
    const sid = sha256(token);
    const s = db.sessions[sid];
    const now = Date.now();
    if (s && now - s.createdAt <= SESSION_TTL_MS && now - s.lastSeen <= SESSION_IDLE_MS) {
      s.lastSeen = now;
      req.session = s;
      req.sessionId = sid;
      persist();
    } else if (s) {
      delete db.sessions[sid];
      persist();
    }
  }
  next();
}

export function requireAuth(req, res, next) {
  if (!req.session || !db.owner) return res.status(401).json({ error: 'UNAUTHORIZED' });
  next();
}

export function requireMfa(req, res, next) {
  if (!req.session || !db.owner) return res.status(401).json({ error: 'UNAUTHORIZED' });
  if (!db.owner.totpEnabled) {
    return res.status(403).json({ error: 'NEED_2FA_ENROLL', message: 'Enable two-factor authentication to continue.' });
  }
  if (!req.session.mfa) return res.status(403).json({ error: 'NEED_2FA_VERIFY', message: 'Verify your 2FA code.' });
  next();
}

export function requireCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!req.session) return res.status(401).json({ error: 'UNAUTHORIZED' });
  const header = req.headers['x-csrf'];
  if (header && req.session.csrf && safeEqual(String(header), req.session.csrf)) return next();
  return res.status(403).json({ error: 'CSRF_FAILED' });
}

/* ------------------------------ rate limits ----------------------------- */

const buckets = new Map();

export function rateLimit({ name, windowMs, max, keyFn }) {
  return (req, res, next) => {
    const key = `${name}:${keyFn ? keyFn(req) : clientIp(req)}`;
    const now = Date.now();
    const bucket = buckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    bucket.count += 1;
    if (bucket.count > max) {
      const retry = Math.ceil((bucket.resetAt - now) / 1000);
      res.setHeader('Retry-After', String(Math.max(1, retry)));
      return res.status(429).json({ error: 'RATE_LIMITED', message: `Too many attempts. Try again in ${Math.max(1, retry)}s.` });
    }
    return next();
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (now > b.resetAt) buckets.delete(k);
}, 60000).unref();

/* --------------------------------- routes ------------------------------- */

export const authRouter = express.Router();

const loginLimiter = rateLimit({ name: 'login', windowMs: 10 * 60 * 1000, max: 10 });

function ownerPublic() {
  return db.owner
    ? { email: db.owner.email, totpEnabled: Boolean(db.owner.totpEnabled), createdAt: db.owner.createdAt }
    : null;
}

authRouter.get('/status', (req, res) => {
  res.json({
    setupRequired: !db.owner,
    authenticated: Boolean(req.session),
    mfaVerified: Boolean(req.session?.mfa),
    mfaRequired: Boolean(db.owner?.totpEnabled),
    needMfaEnroll: Boolean(req.session && db.owner && !db.owner.totpEnabled),
    csrf: req.session?.csrf || null,
    owner: ownerPublic(),
    platformName: db.settings.platformName,
  });
});

authRouter.post('/setup', loginLimiter, (req, res) => {
  if (db.owner) return res.status(403).json({ error: 'ALREADY_SET_UP', message: 'Owner account already exists.' });
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: 'BAD_EMAIL', message: 'Enter a valid email address.' });
  const pwError = validatePassword(password);
  if (pwError) return res.status(400).json({ error: 'WEAK_PASSWORD', message: pwError });

  db.owner = {
    email,
    passwordHash: hashPassword(password),
    totpEnabled: false,
    totpSecretEnc: null,
    totpPendingEnc: null,
    recoveryCodes: [],
    createdAt: nowIso(),
  };
  const { session } = createSession(req, res, false);
  audit('owner.created', { email }, req);
  res.json({ ok: true, csrf: session.csrf, needMfaEnroll: true });
});

authRouter.post('/login', loginLimiter, (req, res) => {
  if (!db.owner) return res.status(409).json({ error: 'SETUP_REQUIRED', message: 'Complete first-time owner setup first.' });
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const ok = email === db.owner.email && verifyPassword(password, db.owner.passwordHash);
  if (!ok) {
    audit('login.failed', { email }, req);
    return res.status(401).json({ error: 'BAD_CREDENTIALS', message: 'Invalid email or password.' });
  }
  if (db.owner.totpEnabled) {
    const challenge = signToken(
      { purpose: '2fa', exp: Date.now() + CHALLENGE_TTL_MS, ip: clientIp(req) },
      getAppSecret(DATA_DIR),
    );
    return res.json({ stage: '2fa', challenge });
  }
  const { session } = createSession(req, res, false);
  audit('login.success', { email, mfa: false }, req);
  res.json({ stage: 'ok', csrf: session.csrf, needMfaEnroll: true });
});

authRouter.post('/2fa/verify', loginLimiter, (req, res) => {
  if (!db.owner?.totpEnabled) return res.status(400).json({ error: 'NO_2FA' });
  const challenge = verifyToken(req.body?.challenge, getAppSecret(DATA_DIR));
  if (!challenge || challenge.purpose !== '2fa' || challenge.exp < Date.now()) {
    return res.status(400).json({ error: 'CHALLENGE_EXPIRED', message: 'Login attempt expired. Log in again.' });
  }
  const code = String(req.body?.code || '').trim();
  let passed = false;
  const secret = decryptTotpSecret(db.owner.totpSecretEnc);
  if (secret && verifyTotp(secret, code)) passed = true;
  else if (consumeRecoveryCode(code)) passed = true;
  if (!passed) {
    audit('login.2fa_failed', {}, req);
    return res.status(401).json({ error: 'BAD_2FA', message: 'Invalid authentication code.' });
  }
  const { session } = createSession(req, res, true);
  audit('login.success', { email: db.owner.email, mfa: true }, req);
  res.json({ stage: 'ok', csrf: session.csrf });
});

authRouter.post('/logout', (req, res) => {
  if (req.sessionId) {
    delete db.sessions[req.sessionId];
    persist();
  }
  appendCookie(res, cookieHeader(req, SESSION_COOKIE, '', { sameSite: 'Strict', maxAge: 0 }));
  res.json({ ok: true });
});

authRouter.post('/2fa/setup', requireAuth, requireCsrf, async (req, res) => {
  if (db.owner.totpEnabled) return res.status(409).json({ error: 'ALREADY_ENABLED' });
  const secret = base32Encode(crypto.randomBytes(20));
  db.owner.totpPendingEnc = encryptTotpSecret(secret);
  persist();
  const issuer = (db.settings.platformName || 'PRIVATE LIVE').replace(/[^A-Za-z0-9 ]/g, '').trim() || 'PRIVATE LIVE';
  const label = encodeURIComponent(`${issuer}:${db.owner.email}`);
  const otpauth = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
  let qr = null;
  try {
    qr = await QRCode.toDataURL(otpauth, { margin: 1, width: 240, color: { dark: '#000000', light: '#ffffff' } });
  } catch {
    qr = null;
  }
  res.json({ secret, otpauth, qr });
});

authRouter.post('/2fa/activate', requireAuth, requireCsrf, (req, res) => {
  if (db.owner.totpEnabled) return res.status(409).json({ error: 'ALREADY_ENABLED' });
  if (!db.owner.totpPendingEnc) return res.status(400).json({ error: 'NO_PENDING_SETUP' });
  const secret = decryptTotpSecret(db.owner.totpPendingEnc);
  if (!secret) return res.status(500).json({ error: 'SECRET_UNREADABLE' });
  if (!verifyTotp(secret, String(req.body?.code || ''))) {
    return res.status(400).json({ error: 'BAD_CODE', message: 'That code did not match. Check your authenticator app and try again.' });
  }
  db.owner.totpSecretEnc = db.owner.totpPendingEnc;
  db.owner.totpPendingEnc = null;
  db.owner.totpEnabled = true;
  db.owner.totpEnabledAt = nowIso();
  const codes = generateRecoveryCodes();
  db.owner.recoveryCodes = codes.map((c) => ({ hash: c.hash, used: false }));
  db.owner.recoveryCodesGeneratedAt = nowIso();
  if (req.session) req.session.mfa = true;
  persist();
  audit('owner.2fa_enabled', {}, req);
  res.json({ ok: true, recoveryCodes: codes.map((c) => c.code), csrf: req.session?.csrf });
});

authRouter.post('/2fa/reset', requireAuth, requireCsrf, (req, res) => {
  const password = String(req.body?.password || '');
  if (!verifyPassword(password, db.owner.passwordHash)) {
    return res.status(401).json({ error: 'BAD_CREDENTIALS', message: 'Password is incorrect.' });
  }
  db.owner.totpEnabled = false;
  db.owner.totpSecretEnc = null;
  db.owner.totpPendingEnc = null;
  db.owner.recoveryCodes = [];
  if (req.session) req.session.mfa = false;
  revokeOtherSessions(req.sessionId);
  persist();
  audit('owner.2fa_reset', {}, req);
  res.json({ ok: true, needMfaEnroll: true });
});

authRouter.post('/password', requireAuth, requireMfa, requireCsrf, (req, res) => {
  const current = String(req.body?.current || '');
  const next = String(req.body?.next || '');
  if (!verifyPassword(current, db.owner.passwordHash)) {
    return res.status(401).json({ error: 'BAD_CREDENTIALS', message: 'Current password is incorrect.' });
  }
  const pwError = validatePassword(next);
  if (pwError) return res.status(400).json({ error: 'WEAK_PASSWORD', message: pwError });
  db.owner.passwordHash = hashPassword(next);
  db.owner.passwordChangedAt = nowIso();
  revokeOtherSessions(req.sessionId);
  audit('owner.password_changed', {}, req);
  res.json({ ok: true });
});

authRouter.get('/sessions', requireAuth, requireMfa, (req, res) => {
  pruneSessions();
  res.json({
    sessions: Object.values(db.sessions).map((s) => ({
      id: s.id.slice(0, 12),
      current: s.id === req.sessionId,
      mfa: s.mfa,
      ip: s.ip,
      ua: s.ua,
      createdAt: s.createdAt,
      lastSeen: s.lastSeen,
    })),
  });
});

authRouter.post('/sessions/revoke', requireAuth, requireMfa, requireCsrf, (req, res) => {
  const target = String(req.body?.id || '');
  if (target === 'all') {
    revokeOtherSessions(req.sessionId);
    audit('sessions.revoked_all', {}, req);
    return res.json({ ok: true });
  }
  const sid = Object.keys(db.sessions).find((k) => k === req.sessionId && false);
  for (const key of Object.keys(db.sessions)) {
    if (db.sessions[key].id.startsWith(target) && key !== req.sessionId) delete db.sessions[key];
  }
  persist();
  audit('sessions.revoked', { target }, req);
  res.json({ ok: true });
});

export { SESSION_COOKIE };
