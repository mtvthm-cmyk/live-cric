import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';
import { DATA_DIR, UPLOAD_DIR, db, audit } from './db.js';
import { loadSession, authRouter } from './auth.js';
import { adminRouter, publicRouter, registerSiteRoutes } from './events.js';
import { razorpayWebhook, createOrder, verifyPayment } from './payments.js';
import { attachStudio, attachWatch } from './studio.js';
import { clientIp, parseCookies, sha256, randomHex } from './util.js';

const PORT = Number(process.env.PORT) || 3000;
const ROOT = process.cwd();
const DIST = path.join(ROOT, 'dist');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

/* ------------------------------ security headers ------------------------- */

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self), fullscreen=(self), picture-in-picture=(self)');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://checkout.razorpay.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      "connect-src 'self' ws: wss: https://api.razorpay.com https://lumberjack.razorpay.com",
      "frame-src https://api.razorpay.com https://checkout.razorpay.com",
      "font-src 'self' data:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self' https://api.razorpay.com",
      "frame-ancestors 'none'",
    ].join('; ')
  );
  next();
});

/* --------------------------- CSRF origin checking ------------------------ */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
app.use((req, res, next) => {
  if (SAFE_METHODS.has(req.method)) return next();
  if (req.path === '/api/webhooks/razorpay') return next();
  const origin = req.headers.origin;
  if (origin) {
    let host = '';
    try {
      host = new URL(origin).host;
    } catch {
      host = '';
    }
    const allowed = new Set([
      String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim(),
      String(req.headers.host || ''),
    ]);
    if (!host || !allowed.has(host)) {
      return res.status(403).json({ error: 'BAD_ORIGIN' });
    }
  }
  next();
});

/* ------------------------------- webhooks -------------------------------- */

app.post('/api/webhooks/razorpay', express.raw({ type: () => true, limit: '1mb' }), (req, res, next) => {
  razorpayWebhook(req, res).catch(next);
});

app.use(express.json({ limit: '1mb' }));
app.use(loadSession);

/* --------------------------------- api ----------------------------------- */

app.get('/api/health', (req, res) => res.json({ ok: true, time: Date.now() }));
app.use('/api/auth', authRouter);
app.use('/api/admin', adminRouter);
app.post('/api/public/events/:slug/order', (req, res, next) => createOrder(req, res).catch(next));
app.post('/api/public/events/:slug/verify', (req, res, next) => verifyPayment(req, res).catch(next));
app.use('/api/public', publicRouter);
registerSiteRoutes(app);

app.use('/api', (req, res) => res.status(404).json({ error: 'NOT_FOUND' }));

/* ------------------------------ static client ---------------------------- */

if (fs.existsSync(path.join(DIST, 'index.html'))) {
  app.use(
    express.static(DIST, {
      index: false,
      setHeaders(res, filePath) {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    })
  );
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(DIST, 'index.html'));
  });
} else {
  app.use((req, res) => {
    res.status(503).type('text/plain').send('Client bundle not built. Run `npm run build`.');
  });
}

/* ------------------------------ error handler ---------------------------- */

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err?.status || err?.statusCode || 500;
  if (status >= 500) {
    audit('server.error', { path: req.path, message: String(err?.message || err).slice(0, 300) });
    console.error('[server error]', err);
  }
  res.status(status).json({
    error: status === 413 ? 'TOO_LARGE' : status === 400 ? 'BAD_REQUEST' : 'SERVER_ERROR',
    message: status === 413 ? 'Payload too large.' : status === 400 ? 'Malformed request.' : 'Something went wrong.',
  });
});

/* -------------------------------- server -------------------------------- */

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    socket.destroy();
    return;
  }
  const pathname = url.pathname;
  if (pathname === '/ws/studio') {
    wss.handleUpgrade(req, socket, head, (ws) => attachStudio(ws, req, url));
  } else if (pathname === '/ws/watch') {
    wss.handleUpgrade(req, socket, head, (ws) => attachWatch(ws, req, url));
  } else {
    socket.destroy();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Private Live platform listening on 0.0.0.0:${PORT}`);
  audit('server.started', { port: PORT });
});

process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
  audit('server.unhandled_rejection', { message: String(err?.message || err).slice(0, 200) });
});
