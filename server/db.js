import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), '.data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');

function defaults() {
  return {
    version: 1,
    owner: null,
    settings: {
      platformName: 'PRIVATE LIVE',
      tagline: 'Private paid live broadcasts',
      publicAccessEnabled: true,
      currency: 'INR',
      defaultPrice: 19900,
      supportNote: '',
      allowPrepay: true,
    },
    sessions: {},
    events: {},
    media: {},
    transactions: {},
    entitlements: {},
    grantLinks: {},
    paymentLinks: {},
    audit: [],
  };
}

function load() {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const base = defaults();
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...base,
      ...parsed,
      settings: { ...base.settings, ...(parsed.settings || {}) },
    };
  } catch {
    return base;
  }
}

export const db = load();

export function audit(type, detail = {}, req = null) {
  db.audit.unshift({
    id: Math.random().toString(36).slice(2, 10),
    type,
    detail,
    at: new Date().toISOString(),
    ip: req ? String(req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0] : null,
  });
  if (db.audit.length > 500) db.audit.length = 500;
  persist();
}

let timer = null;

export function persist(immediate = false) {
  const write = () => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = `${DB_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, DB_FILE);
    } catch (err) {
      console.error('[db] persist failed', err.message);
    }
  };
  if (immediate) {
    if (timer) clearTimeout(timer);
    timer = null;
    write();
    return;
  }
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    write();
  }, 150);
  if (typeof timer.unref === 'function') timer.unref();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    persist(true);
    process.exit(0);
  });
}
process.on('exit', () => {
  if (timer) {
    clearTimeout(timer);
    timer = null;
    try {
      fs.writeFileSync(DB_FILE, JSON.stringify(db));
    } catch {
      /* ignore */
    }
  }
});
