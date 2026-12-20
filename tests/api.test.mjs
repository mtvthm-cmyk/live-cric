import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import WebSocket from 'ws';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 4500 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const WS_BASE = `ws://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'privatelive-test-'));
const APP_SECRET = crypto.randomBytes(32).toString('hex');

/* ------------------------------ helpers ---------------------------------- */

class Client {
  constructor() {
    this.cookies = new Map();
  }
  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  absorb(res) {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of list) {
      const [pair] = c.split(';');
      const idx = pair.indexOf('=');
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  async req(method, p, { body, headers = {}, redirect = 'manual' } = {}) {
    const h = { ...headers };
    if (this.cookies.size) h.Cookie = this.cookieHeader();
    let payload;
    if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(BASE + p, { method, headers: h, body: payload, redirect });
    this.absorb(res);
    return res;
  }
  async json(method, p, body, headers) {
    const res = await this.req(method, p, { body, headers });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  }
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(str) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of String(str).toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
function totp(secret) {
  const key = b32decode(secret);
  const counter = Math.floor(Date.now() / 30000);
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

/** Collects both JSON and binary frames from a ws connection. */
function openSocket(url, headers = {}) {
  const ws = new WebSocket(url, { headers });
  const json = [];
  const binary = [];
  const waiters = [];
  let closed = null;
  const notify = () => {
    for (const w of [...waiters]) {
      const hit = w.pred(json, binary, closed);
      if (hit) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(hit);
      }
    }
  };
  ws.on('message', (data, isBinary) => {
    if (isBinary) binary.push(Buffer.from(data));
    else {
      try {
        json.push(JSON.parse(data.toString()));
      } catch {
        /* ignore malformed frame */
      }
    }
    notify();
  });
  ws.on('close', (code, reason) => {
    closed = { code, reason: reason.toString() };
    notify();
  });
  ws.on('error', () => {});
  return {
    ws,
    json,
    binary,
    get closed() {
      return closed;
    },
    waitFor(pred, timeoutMs = 4000) {
      const hit = pred(json, binary, closed);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error('timed out waiting for ws frame'));
        }, timeoutMs).unref?.();
      });
    },
    waitJson(t, timeoutMs) {
      return this.waitFor((j) => j.find((m) => m.t === t) || null, timeoutMs);
    },
    close() {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    },
  };
}

async function waitForHealth() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

/* ------------------------------- lifecycle ------------------------------- */

let server;
let serverLog = '';
let enrolledSecret = '';

test.before(async () => {
  server = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR, APP_SECRET, NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => (serverLog += d.toString()));
  server.stderr.on('data', (d) => (serverLog += d.toString()));
  await waitForHealth();
});

test.after(async () => {
  if (server) {
    server.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    if (!server.killed) server.kill('SIGKILL');
  }
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

/* --------------------------------- tests --------------------------------- */

test('end-to-end: owner auth, paid access gate, live relay', async (t) => {
  const owner = new Client();
  const viewer = new Client();
  let csrf = null;
  let event = null;
  let grantToken = null;

  await t.test('fresh install reports setup required', async () => {
    const res = await owner.req('GET', '/api/auth/status');
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.setupRequired, true);
    assert.equal(data.authenticated, false);
  });

  await t.test('admin API is locked before setup', async () => {
    const res = await owner.req('GET', '/api/admin/overview');
    assert.equal(res.status, 401);
  });

  await t.test('owner setup creates the single owner account', async () => {
    const res = await owner.req('POST', '/api/auth/setup', {
      body: { email: 'owner@example.com', password: 'Correct-Horse-Battery-9!' },
    });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    assert.equal(data.ok, true);
    assert.ok(data.csrf);
    csrf = data.csrf;
    assert.ok(owner.cookies.has('adm_session'), 'session cookie set');
    // Second setup must be refused.
    const again = await new Client().json('POST', '/api/auth/setup', {
      email: 'attacker@example.com',
      password: 'Correct-Horse-Battery-9!',
    });
    assert.equal(again.status, 403);
  });

  await t.test('admin write without CSRF token is rejected', async () => {
    const res = await owner.json('POST', '/api/admin/events', {
      title: 'Should not exist',
      startsAt: new Date().toISOString(),
      price: 19900,
    });
    assert.equal(res.status, 403);
  });

  await t.test('2FA enrollment is required before admin access', async () => {
    const blocked = await owner.json('GET', '/api/admin/overview');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.error, 'NEED_2FA_ENROLL');

    const setup = await owner.json('POST', '/api/auth/2fa/setup', {}, { 'X-CSRF': csrf });
    assert.equal(setup.status, 200, JSON.stringify(setup.data));
    assert.ok(setup.data.secret);
    assert.match(setup.data.otpauth, /^otpauth:\/\/totp\//);
    enrolledSecret = setup.data.secret;

    const bad = await owner.json('POST', '/api/auth/2fa/activate', { code: '000000' }, { 'X-CSRF': csrf });
    assert.equal(bad.status, 400, 'wrong code must be refused');

    const activate = await owner.json(
      'POST',
      '/api/auth/2fa/activate',
      { code: totp(setup.data.secret) },
      { 'X-CSRF': csrf },
    );
    assert.equal(activate.status, 200, JSON.stringify(activate.data));
    assert.ok(Array.isArray(activate.data.recoveryCodes) && activate.data.recoveryCodes.length >= 8);
    if (activate.data.csrf) csrf = activate.data.csrf;

    const status = await (await owner.req('GET', '/api/auth/status')).json();
    assert.equal(status.authenticated, true);
    assert.equal(status.mfaVerified, true);
  });

  await t.test('login requires password then TOTP code', async () => {
    const fresh = new Client();
    const wrongPw = await fresh.json('POST', '/api/auth/login', {
      email: 'owner@example.com',
      password: 'wrong-password-123',
    });
    assert.equal(wrongPw.status, 401);

    const step1 = await fresh.json('POST', '/api/auth/login', {
      email: 'owner@example.com',
      password: 'Correct-Horse-Battery-9!',
    });
    assert.equal(step1.status, 200);
    assert.equal(step1.data.stage, '2fa');
    assert.ok(step1.data.challenge);

    // Password alone must not create an authenticated session.
    const pre = await (await fresh.req('GET', '/api/auth/status')).json();
    assert.equal(pre.authenticated, false);

    const badCode = await fresh.json('POST', '/api/auth/2fa/verify', { challenge: step1.data.challenge, code: '111111' });
    assert.equal(badCode.status, 401);

    const setup = await owner.json('POST', '/api/auth/2fa/setup', {}, { 'X-CSRF': csrf });
    assert.equal(setup.status, 409, '2FA already enabled');

    const step2 = await fresh.json('POST', '/api/auth/2fa/verify', {
      challenge: step1.data.challenge,
      code: totp(enrolledSecret),
    });
    assert.equal(step2.status, 200, JSON.stringify(step2.data));
    assert.equal(step2.data.stage, 'ok');
    assert.ok(fresh.cookies.has('adm_session'), 'verified session issued');
  });

  await t.test('create event with unguessable slug', async () => {
    const res = await owner.json(
      'POST',
      '/api/admin/events',
      {
        title: 'Private Live Session',
        description: 'Owner-controlled paid broadcast.',
        startsAt: new Date(Date.now() + 3600_000).toISOString(),
        price: 49900,
      },
      { 'X-CSRF': csrf },
    );
    assert.equal(res.status, 201, JSON.stringify(res.data));
    event = res.data.event;
    assert.equal(event.status, 'scheduled');
    assert.ok(event.slug && event.slug.length >= 20, 'slug is long and random');
    assert.equal(event.price, 49900);
  });

  await t.test('public event page shows details but no broadcast before payment', async () => {
    const res = await viewer.req('GET', `/api/public/events/${event.slug}`);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.event.title, 'Private Live Session');
    assert.equal(data.event.status, 'scheduled');
    assert.equal(data.event.hasAccess, false);
    assert.equal(data.event.viewerCount, 0);

    const tok = await viewer.json('GET', `/api/public/events/${event.slug}/watch-token`);
    assert.equal(tok.status, 403);
    assert.equal(tok.data.error, 'PAYMENT_REQUIRED');
  });

  await t.test('unknown event URLs return 404 and never leak data', async () => {
    const res = await new Client().json('GET', '/api/public/events/this-slug-does-not-exist-000000');
    assert.equal(res.status, 404);
  });

  await t.test('checkout order fails honestly when Razorpay keys are absent', async () => {
    const res = await viewer.json('POST', `/api/public/events/${event.slug}/order`, {});
    assert.equal(res.status, 503);
    assert.equal(res.data.error, 'PAYMENTS_NOT_CONFIGURED');
  });

  await t.test('owner grant link gives manual access to a viewer', async () => {
    const res = await owner.json('POST', `/api/admin/events/${event.id}/grant-link`, {}, { 'X-CSRF': csrf });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.ok(res.data.token);
    assert.ok(res.data.url.includes(`/e/${event.slug}/grant/`));
    grantToken = res.data.token;

    // A different visitor (no grant) still has no access.
    const stranger = new Client();
    const denied = await stranger.json('GET', `/api/public/events/${event.slug}/watch-token`);
    assert.equal(denied.status, 403);

    // The granted visitor redeems the link.
    const redeem = await viewer.req('GET', `/e/${event.slug}/grant/${grantToken}`);
    assert.equal(redeem.status, 302);
    assert.equal(redeem.headers.get('location'), `/e/${event.slug}?granted=1`);
    assert.ok(viewer.cookies.has('vid'), 'viewer identity cookie issued');

    const pub = await (await viewer.req('GET', `/api/public/events/${event.slug}`)).json();
    assert.equal(pub.event.hasAccess, true);

    // Still scheduled: no stream yet.
    const tok = await viewer.json('GET', `/api/public/events/${event.slug}/watch-token`);
    assert.equal(tok.status, 409);
    assert.equal(tok.data.error, 'NOT_STARTED');

    // Re-using the one-time grant link from another viewer grants nothing.
    const replayer = new Client();
    const reuse = await replayer.req('GET', `/e/${event.slug}/grant/${grantToken}`);
    assert.equal(reuse.status, 302);
    assert.match(reuse.headers.get('location') || '', /grant=/);
    const reuseTok = await replayer.json('GET', `/api/public/events/${event.slug}/watch-token`);
    assert.equal(reuseTok.status, 403);
  });

  await t.test('studio socket rejects unauthenticated and unauthorized clients', async () => {
    const anon = openSocket(`${WS_BASE}/ws/studio?event=${event.id}`);
    await anon.waitFor((j, b, closed) => closed, 3000);
    assert.equal(anon.closed.code, 4401);

    const anonWatch = openSocket(`${WS_BASE}/ws/watch?token=forged-token`);
    await anonWatch.waitFor((j, b, closed) => closed, 3000);
    assert.equal(anonWatch.closed.code, 4401);
  });

  let studio;
  let viewer1;
  let viewer2;

  await t.test('studio goes live and relays the stream to a paid viewer', async () => {
    studio = openSocket(`${WS_BASE}/ws/studio?event=${event.id}`, { Cookie: owner.cookieHeader() });
    const ready = await studio.waitJson('studio-ready');
    assert.equal(ready.event.id, event.id);
    assert.equal(ready.viewers, 0);

    // Publish an init segment + two media chunks on the high rendition, then go live.
    studio.ws.send(Buffer.concat([Buffer.from([0, 0]), Buffer.from('INIT-SEGMENT-HIGH')]));
    studio.ws.send(Buffer.concat([Buffer.from([0, 1]), Buffer.from('CHUNK-ONE')]));
    studio.ws.send(JSON.stringify({ t: 'start' }));
    const stateMsg = await studio.waitFor((j) => j.find((m) => m.t === 'state' && m.state === 'live') || null);
    assert.equal(stateMsg.state, 'live');

    const tokRes = await viewer.json('GET', `/api/public/events/${event.slug}/watch-token`);
    assert.equal(tokRes.status, 200, JSON.stringify(tokRes.data));
    assert.equal(tokRes.data.state, 'live');
    assert.ok(tokRes.data.token);

    viewer1 = openSocket(`${WS_BASE}/ws/watch?token=${tokRes.data.token}`);
    const hello = await viewer1.waitJson('hello');
    assert.equal(hello.state, 'live');
    assert.equal(hello.quality, 'high');
    assert.deepEqual(hello.renditions, ['high']);

    const reset = await viewer1.waitJson('reset');
    assert.equal(reset.r, 'high');
    await viewer1.waitFor((j, b) => b.length >= 2);
    assert.equal(viewer1.binary[0].toString(), 'INIT-SEGMENT-HIGH', 'init segment delivered first');
    assert.equal(viewer1.binary[1].toString(), 'CHUNK-ONE', 'live chunk delivered');

    // A new live chunk reaches the connected viewer.
    studio.ws.send(Buffer.concat([Buffer.from([0, 1]), Buffer.from('CHUNK-TWO')]));
    await viewer1.waitFor((j, b) => b.length >= 3);
    assert.equal(viewer1.binary[2].toString(), 'CHUNK-TWO');

    // Counts reflect real connected viewers, and only after connect.
    const countOn = await (await viewer.req('GET', `/api/public/events/${event.slug}/count`)).json();
    assert.equal(countOn.viewerCount, 1);

    const adminCount = await studio.waitFor((j) => j.filter((m) => m.t === 'viewers').pop()?.['connected'] === 1 && j.find((m) => m.t === 'viewers' && m.connected === 1));
    assert.equal(adminCount.connected, 1);
  });

  await t.test('pause, resume and quality switch are pushed to viewers', async () => {
    studio.ws.send(JSON.stringify({ t: 'pause' }));
    const paused = await viewer1.waitFor((j) => j.find((m) => m.t === 'state' && m.state === 'paused') || null);
    assert.equal(paused.state, 'paused');

    const pub = await (await viewer.req('GET', `/api/public/events/${event.slug}`)).json();
    assert.equal(pub.event.status, 'paused');

    studio.ws.send(JSON.stringify({ t: 'resume' }));
    const resumed = await viewer1.waitFor((j) => j.filter((m) => m.t === 'state').some((m) => m.state === 'live'), 4000);
    assert.ok(resumed);

    // Publish a low rendition, then the viewer pins to it.
    studio.ws.send(Buffer.concat([Buffer.from([1, 0]), Buffer.from('INIT-SEGMENT-LOW')]));
    studio.ws.send(Buffer.concat([Buffer.from([1, 1]), Buffer.from('LOW-CHUNK')]));
    // High rendition keeps streaming; low is now also available.
    studio.ws.send(Buffer.concat([Buffer.from([0, 1]), Buffer.from('CHUNK-THREE')]));
    viewer1.ws.send(JSON.stringify({ t: 'quality', r: 'low' }));
    await viewer1.waitFor(
      (j, b) => b.some((x) => x.toString() === 'LOW-CHUNK'),
      4000,
    );
    const q = await viewer1.waitFor((j) => j.find((m) => m.t === 'quality' && m.quality === 'low') || null);
    assert.equal(q.available, true);
    assert.equal(q.quality, 'low');
  });

  await t.test('revoking access kicks that viewer and blocks new tokens', async () => {
    const victim = new Client();
    const gl = await owner.json('POST', `/api/admin/events/${event.id}/grant-link`, {}, { 'X-CSRF': csrf });
    assert.equal(gl.status, 200);
    const redeem = await victim.req('GET', `/e/${event.slug}/grant/${gl.data.token}`);
    assert.equal(redeem.status, 302);
    assert.equal(redeem.headers.get('location'), `/e/${event.slug}?granted=1`);

    const vtok = await victim.json('GET', `/api/public/events/${event.slug}/watch-token`);
    assert.equal(vtok.status, 200, JSON.stringify(vtok.data));
    const vws = openSocket(`${WS_BASE}/ws/watch?token=${vtok.data.token}`);
    const hello = await vws.waitJson('hello');
    assert.equal(hello.state, 'live');

    const vid = victim.cookies.get('vid');
    const audience = await (await owner.req('GET', `/api/admin/events/${event.id}/audience`)).json();
    const ent = audience.entitlements.find((e) => e.viewerId === vid && !e.revokedAt);
    assert.ok(ent, 'entitlement listed for the granted viewer');

    const rev = await owner.json('POST', `/api/admin/entitlements/${ent.id}/revoke`, {}, { 'X-CSRF': csrf });
    assert.equal(rev.status, 200, JSON.stringify(rev.data));

    const kick = await vws.waitFor((j, b, closed) => closed, 4000);
    assert.ok(kick, 'revoked viewer connection closed');
    vws.close();

    const tok = await victim.json('GET', `/api/public/events/${event.slug}/watch-token`);
    assert.equal(tok.status, 403);

    // The other paid viewer stays entitled and keeps receiving frames.
    // viewer1 pinned to the low rendition in the previous step, so publish on rendition index 1.
    studio.ws.send(Buffer.concat([Buffer.from([1, 1]), Buffer.from('CHUNK-AFTER-REVOKE')]));
    await viewer1.waitFor((j, b) => b.some((x) => x.toString() === 'CHUNK-AFTER-REVOKE'), 4000);
  });

  await t.test('ending the event terminates the viewer connection', async () => {
    const closedP = viewer1.waitFor((j, b, closed) => closed, 5000);
    studio.ws.send(JSON.stringify({ t: 'end' }));
    const endedMsg = await viewer1.waitFor((j) => j.find((m) => m.t === 'state' && m.state === 'ended') || null);
    assert.equal(endedMsg.state, 'ended');
    const closed = await closedP;
    assert.equal(closed.code, 4000);

    const pub = await (await viewer.req('GET', `/api/public/events/${event.slug}`)).json();
    assert.equal(pub.event.status, 'ended');
    assert.ok(pub.event.endedAt);

    const tok = await viewer.json('GET', `/api/public/events/${event.slug}/watch-token`);
    assert.equal(tok.status, 409, 'no stream token after the event ended');
    assert.equal(tok.data.error, 'EVENT_ENDED');

    const studioEnded = await studio.waitJson('ended');
    assert.ok(studioEnded);
    studio.close();
    viewer1.close();
  });

  await t.test('owner can disable and archive an event, blocking public access', async () => {
    const created = await owner.json(
      'POST',
      '/api/admin/events',
      { title: 'Second event', startsAt: new Date().toISOString(), price: 19900 },
      { 'X-CSRF': csrf },
    );
    assert.equal(created.status, 201);
    const ev2 = created.data.event;

    const dis = await owner.json('POST', `/api/admin/events/${ev2.id}/action`, { action: 'disable' }, { 'X-CSRF': csrf });
    assert.equal(dis.status, 200, JSON.stringify(dis.data));
    const pub = await new Client().json('GET', `/api/public/events/${ev2.slug}`);
    assert.equal(pub.status, 404, 'disabled event hidden from public');

    const en = await owner.json('POST', `/api/admin/events/${ev2.id}/action`, { action: 'enable' }, { 'X-CSRF': csrf });
    assert.equal(en.status, 200);
    const pub2 = await new Client().json('GET', `/api/public/events/${ev2.slug}`);
    assert.equal(pub2.status, 200);

    const arch = await owner.json('POST', `/api/admin/events/${ev2.id}/action`, { action: 'archive' }, { 'X-CSRF': csrf });
    assert.equal(arch.status, 200);
    const pub3 = await new Client().json('GET', `/api/public/events/${ev2.slug}`);
    assert.equal(pub3.status, 404);
  });

  await t.test('overview reports revenue and payment configuration state', async () => {
    const res = await owner.json('GET', '/api/admin/overview');
    assert.equal(res.status, 200);
    assert.equal(res.data.paymentsConfigured, false, 'no fake payment success without keys');
    // Archived events are excluded from the active total; only the first event counts here.
    assert.equal(res.data.totals.totalEvents, 1);
    assert.ok(Array.isArray(res.data.events));
  });

  await t.test('emergency shutdown ends every live broadcast', async () => {
    const created = await owner.json(
      'POST',
      '/api/admin/events',
      { title: 'Shutdown target', startsAt: new Date().toISOString(), price: 19900 },
      { 'X-CSRF': csrf },
    );
    const ev3 = created.data.event;
    await owner.json('POST', `/api/admin/events/${ev3.id}/action`, { action: 'start' }, { 'X-CSRF': csrf });
    const shut = await owner.json('POST', '/api/admin/shutdown', {}, { 'X-CSRF': csrf });
    assert.equal(shut.status, 200, JSON.stringify(shut.data));
    const detail = await (await owner.req('GET', `/api/admin/events/${ev3.id}`)).json();
    assert.equal(detail.event.status, 'ended');
  });

  await t.test('razorpay webhook will not accept unverified calls', async () => {
    const res = await fetch(`${BASE}/api/webhooks/razorpay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': 'deadbeef' },
      body: JSON.stringify({ event: 'payment.captured', payload: {} }),
    });
    const data = await res.json();
    // Without a configured webhook secret the route refuses (503); with one, a bad signature is 400.
    assert.ok([400, 503].includes(res.status), `unexpected status ${res.status}`);
    assert.ok(['WEBHOOK_NOT_CONFIGURED', 'INVALID_SIGNATURE'].includes(data.error), JSON.stringify(data));
  });

  await t.test('public viewer shell and admin shell are served as SPA routes', async () => {
    const pubHtml = await (await fetch(`${BASE}/e/${event.slug}`)).text();
    assert.match(pubHtml, /<div id="root">/);
    const adminHtml = await (await fetch(`${BASE}/admin`)).text();
    assert.match(adminHtml, /<div id="root">/);
  });
});
