import { WebSocket } from 'ws';
import { db, persist, audit } from './db.js';
import { verifyWatchToken, findActiveEntitlement } from './access.js';
import { parseCookies, sha256 } from './util.js';
import { SESSION_COOKIE } from './auth.js';

const RING_MAX_CHUNKS = 24;
const RING_MAX_BYTES = 2.5 * 1024 * 1024;
const SNAPSHOT_CHUNKS = 8;
const MAX_BUFFERED = 4 * 1024 * 1024; // slow-viewer cutoff to protect latency
const RENDITIONS = ['high', 'low'];
const ROOM_TTL_MS = 5 * 60 * 1000;

const rooms = new Map();

function newRendition() {
  return { mime: null, init: null, chunks: [], bytes: 0, seq: 0 };
}

function getRoom(eventId) {
  let room = rooms.get(eventId);
  if (!room) {
    room = {
      eventId,
      broadcaster: null,
      renditions: { high: newRendition(), low: newRendition() },
      viewers: new Map(),
      countTimer: null,
      idleTimer: null,
      lastCount: -1,
    };
    rooms.set(eventId, room);
  }
  if (room.idleTimer) {
    clearTimeout(room.idleTimer);
    room.idleTimer = null;
  }
  return room;
}

function scheduleRoomCleanup(room) {
  if (room.viewers.size || room.broadcaster) return;
  if (room.idleTimer) return;
  room.idleTimer = setTimeout(() => {
    if (!room.viewers.size && !room.broadcaster) {
      room.viewers.clear();
      rooms.delete(room.eventId);
    }
  }, ROOM_TTL_MS);
  if (room.idleTimer.unref) room.idleTimer.unref();
}

export function getViewerCount(eventId) {
  const room = rooms.get(eventId);
  if (!room) return 0;
  let n = 0;
  for (const v of room.viewers.values()) if (!v.preview) n += 1;
  return n;
}

export function getSnapshot(eventId) {
  const room = rooms.get(eventId);
  const high = room?.renditions.high;
  const low = room?.renditions.low;
  return {
    connected: getViewerCount(eventId),
    broadcasting: Boolean(room?.broadcaster),
    hasStream: Boolean(high?.init || low?.init),
    renditions: RENDITIONS.filter((r) => Boolean(room?.renditions[r]?.init)),
    totalSockets: room ? room.viewers.size : 0,
  };
}

function send(ws, payload) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
  } catch {
    /* socket closed mid-send */
  }
}

function sendBinary(ws, buf) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > MAX_BUFFERED) {
    // A viewer that cannot keep up is disconnected so it reconnects at the live edge
    // instead of accumulating seconds of latency.
    try {
      ws.close(4008, 'slow-consumer');
    } catch {
      /* ignore */
    }
    return false;
  }
  try {
    ws.send(buf, { binary: true });
    return true;
  } catch {
    return false;
  }
}

function viewerCountNotify(room) {
  if (room.countTimer) return;
  room.countTimer = setTimeout(() => {
    room.countTimer = null;
    const n = getViewerCount(room.eventId);
    if (n === room.lastCount) return;
    room.lastCount = n;
    const msg = JSON.stringify({ t: 'count', n });
    for (const [ws, v] of room.viewers) if (!v.preview) send(ws, msg);
    const adminMsg = JSON.stringify({ t: 'viewers', connected: n, sockets: room.viewers.size });
    for (const [ws] of room.viewers) if (room.viewers.get(ws)?.preview) send(ws, adminMsg);
    if (room.broadcaster) send(room.broadcaster, JSON.parse(adminMsg));
  }, 250);
  if (room.countTimer.unref) room.countTimer.unref();
}

function sendRingSnapshot(ws, room, renditionId) {
  const r = room.renditions[renditionId];
  if (!r || !r.init) return false;
  send(ws, { t: 'reset', r: renditionId, mime: r.mime, seq: r.seq });
  sendBinary(ws, r.init);
  // Only the freshest chunks are replayed so a joining viewer starts at the live edge.
  const fresh = r.chunks.slice(-SNAPSHOT_CHUNKS);
  for (const chunk of fresh) sendBinary(ws, chunk.data);
  return true;
}

function pushStateToRoom(room, state, reason = null) {
  const msg = reason ? { t: 'state', state, reason } : { t: 'state', state };
  for (const [ws] of room.viewers) send(ws, msg);
  if (room.broadcaster) send(room.broadcaster, { t: 'state', state, reason });
}

export function notifyEventState(eventId, reason = null) {
  const ev = db.events[eventId];
  const room = rooms.get(eventId);
  if (!ev || !room) return;
  pushStateToRoom(room, ev.status, reason);
}

export function endEvent(eventId, reason = 'ended', actor = 'owner') {
  const ev = db.events[eventId];
  if (!ev) return null;
  ev.status = 'ended';
  ev.endedAt = new Date().toISOString();
  ev.updatedAt = new Date().toISOString();
  persist();
  audit('broadcast.ended', { eventId, reason, actor });
  const room = rooms.get(eventId);
  if (room) {
    pushStateToRoom(room, 'ended', reason);
    closeAllViewers(room, 4000, 'ended');
    if (room.broadcaster) send(room.broadcaster, { t: 'ended', reason });
  }
  return ev;
}

function closeAllViewers(room, code, reason) {
  const sockets = [...room.viewers.keys()];
  room.viewers.clear();
  for (const ws of sockets) {
    try {
      ws.close(code, reason);
    } catch {
      /* ignore */
    }
  }
  viewerCountNotify(room);
}

export function kickEntitlement(eventId, entitlementId, reason = 'revoked') {
  const room = rooms.get(eventId);
  if (!room) return 0;
  let count = 0;
  for (const [ws, v] of [...room.viewers.entries()]) {
    if (v.entId === entitlementId) {
      send(ws, { t: 'revoked', reason });
      room.viewers.delete(ws);
      try {
        ws.close(4003, 'revoked');
      } catch {
        /* ignore */
      }
      count += 1;
    }
  }
  if (count) viewerCountNotify(room);
  return count;
}

export function kickViewerId(eventId, viewerId, reason = 'revoked') {
  const room = rooms.get(eventId);
  if (!room) return 0;
  let count = 0;
  for (const [ws, v] of [...room.viewers.entries()]) {
    if (v.viewerId === viewerId && !v.preview) {
      send(ws, { t: 'revoked', reason });
      room.viewers.delete(ws);
      try {
        ws.close(4003, 'revoked');
      } catch {
        /* ignore */
      }
      count += 1;
    }
  }
  if (count) viewerCountNotify(room);
  return count;
}

export function kickAllViewers(eventId, reason = 'shutdown') {
  const room = rooms.get(eventId);
  if (!room) return;
  for (const [ws, v] of [...room.viewers.entries()]) {
    if (!v.preview) {
      send(ws, { t: 'end', reason });
      room.viewers.delete(ws);
      try {
        ws.close(4001, 'shutdown');
      } catch {
        /* ignore */
      }
    }
  }
  viewerCountNotify(room);
}

export function emergencyEndAll() {
  for (const eventId of Object.keys(db.events)) {
    const ev = db.events[eventId];
    if (ev.status === 'live' || ev.status === 'paused') {
      endEvent(eventId, 'emergency-shutdown', 'owner');
      closeAllViewers(getRoom(eventId), 4001, 'emergency-shutdown');
    }
  }
}

export function broadcastStateAfterStatusChange(ev, reason = null) {
  notifyEventState(ev.id, reason);
}

export function resetRoom(eventId) {
  const room = rooms.get(eventId);
  if (room) closeAllViewers(room, 4001, 'disabled');
}

/* ------------------------------ studio socket ---------------------------- */

function adminSessionFromRequest(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const session = db.sessions[sha256(token)];
  if (!session) return null;
  const now = Date.now();
  if (now - session.createdAt > 12 * 60 * 60 * 1000 || now - session.lastSeen > 2 * 60 * 60 * 1000) return null;
  if (!session.mfa || !db.owner?.totpEnabled) return null;
  session.lastSeen = now;
  return session;
}

export function attachStudio(ws, req, url) {
  const session = adminSessionFromRequest(req);
  if (!session) {
    ws.close(4401, 'unauthorized');
    return;
  }
  const eventId = url.searchParams.get('event') || '';
  const ev = db.events[eventId];
  if (!ev) {
    ws.close(4404, 'not-found');
    return;
  }
  const room = getRoom(eventId);
  if (room.broadcaster && room.broadcaster !== ws) {
    // Replace a stale broadcaster socket, but tell the old one it was superseded.
    send(room.broadcaster, { t: 'superseded' });
    try {
      room.broadcaster.close(4000, 'superseded');
    } catch {
      /* ignore */
    }
  }
  room.broadcaster = ws;
  ws.isAlive = true;

  send(ws, {
    t: 'studio-ready',
    event: { id: ev.id, slug: ev.slug, title: ev.title, status: ev.status, price: ev.price, currency: ev.currency },
    viewers: getViewerCount(eventId),
    serverTime: Date.now(),
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf.length < 3) return;
      const rIdx = buf[0];
      const kind = buf[1];
      const renditionId = RENDITIONS[rIdx];
      if (!renditionId) return;
      const r = room.renditions[renditionId];
      const payload = buf.subarray(2);
      if (kind === 0) {
        r.init = Buffer.from(payload);
        r.chunks = [];
        r.bytes = 0;
        r.seq += 1;
        for (const [vws, v] of room.viewers) {
          // If only one rendition is on air, move viewers onto it (unless HD/saver was pinned).
          if (v.rendition === renditionId) {
            sendRingSnapshot(vws, room, renditionId);
            v.ready = true;
          } else if (!room.renditions[v.rendition]?.init && !v.pinned) {
            v.rendition = renditionId;
            sendRingSnapshot(vws, room, renditionId);
            v.ready = true;
          }
        }
        return;
      }
      const entry = { data: Buffer.from(payload), at: Date.now() };
      r.chunks.push(entry);
      r.bytes += entry.data.length;
      while (r.chunks.length > RING_MAX_CHUNKS || (r.bytes > RING_MAX_BYTES && r.chunks.length > 1)) {
        const removed = r.chunks.shift();
        r.bytes -= removed.data.length;
      }
      for (const [vws, v] of room.viewers) {
        if (v.rendition === renditionId && v.ready) sendBinary(vws, entry.data);
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const current = db.events[eventId];
    if (!current) return;

    if (msg.t === 'start') {
      if (Array.isArray(msg.mimes)) {
        // keep the mime per rendition on init frames instead
      }
      if (current.status !== 'live') {
        current.status = 'live';
        current.live = current.live || {};
        current.live.startedAt = current.live.startedAt || new Date().toISOString();
        current.live.lastLiveAt = new Date().toISOString();
        current.updatedAt = new Date().toISOString();
        persist();
        audit('broadcast.started', { eventId });
        pushStateToRoom(room, 'live');
      }
    } else if (msg.t === 'pause') {
      if (current.status === 'live') {
        current.status = 'paused';
        current.live = current.live || {};
        current.live.pausedAt = new Date().toISOString();
        current.updatedAt = new Date().toISOString();
        persist();
        audit('broadcast.paused', { eventId });
        pushStateToRoom(room, 'paused');
      }
    } else if (msg.t === 'resume') {
      if (current.status === 'paused') {
        current.status = 'live';
        current.live = current.live || {};
        current.live.resumedAt = new Date().toISOString();
        delete current.live.pausedAt;
        current.updatedAt = new Date().toISOString();
        persist();
        audit('broadcast.resumed', { eventId });
        pushStateToRoom(room, 'live');
      }
    } else if (msg.t === 'end') {
      endEvent(eventId, msg.reason || 'owner-ended', 'owner');
    } else if (msg.t === 'init') {
      const renditionId = msg.r === 'low' ? 'low' : 'high';
      const r = room.renditions[renditionId];
      if (typeof msg.mime === 'string' && msg.mime.startsWith('video/')) r.mime = msg.mime;
    } else if (msg.t === 'ping') {
      send(ws, { t: 'pong', serverTime: Date.now() });
    }
  });

  ws.on('close', () => {
    if (room.broadcaster !== ws) return;
    room.broadcaster = null;
    const current = db.events[eventId];
    if (current && current.status === 'live') {
      current.status = 'paused';
      current.live = current.live || {};
      current.live.pausedAt = new Date().toISOString();
      current.updatedAt = new Date().toISOString();
      persist();
      audit('broadcast.source_offline', { eventId });
      pushStateToRoom(room, 'paused', 'source-offline');
    }
    scheduleRoomCleanup(room);
  });
}

/* ------------------------------- viewer socket --------------------------- */

export function attachWatch(ws, req, url) {
  const token = url.searchParams.get('token');
  const preview = url.searchParams.get('preview');
  let eventId = null;
  let viewerId = null;
  let entId = null;
  let isPreview = false;
  let requestedQuality = url.searchParams.get('q') || 'auto';
  if (!['high', 'low', 'auto'].includes(requestedQuality)) requestedQuality = 'auto';

  if (token) {
    const payload = verifyWatchToken(token);
    if (!payload) {
      ws.close(4401, 'bad-token');
      return;
    }
    const ev = db.events[payload.eid];
    const ent = db.entitlements[payload.ent];
    if (!ev || !ent || ent.eventId !== payload.eid || ent.revokedAt || ent.viewerId !== payload.vid) {
      ws.close(4403, 'not-entitled');
      return;
    }
    if (!ev.enabled || ev.archived || !db.settings.publicAccessEnabled) {
      ws.close(4404, 'not-available');
      return;
    }
    eventId = payload.eid;
    viewerId = payload.vid;
    entId = ent.id;
  } else if (preview) {
    const session = adminSessionFromRequest(req);
    if (!session) {
      ws.close(4401, 'unauthorized');
      return;
    }
    const ev = db.events[preview];
    if (!ev) {
      ws.close(4404, 'not-found');
      return;
    }
    eventId = ev.id;
    viewerId = 'admin-preview';
    entId = 'preview';
    isPreview = true;
  } else {
    ws.close(4401, 'unauthorized');
    return;
  }

  const ev = db.events[eventId];
  const room = getRoom(eventId);
  ws.isAlive = true;

  const available = RENDITIONS.filter((r) => room.renditions[r].init);
  let rendition = requestedQuality === 'auto' ? (available.includes('high') ? 'high' : available.includes('low') ? 'low' : 'high') : requestedQuality;

  const viewer = { viewerId, entId, rendition, preview: isPreview, connectedAt: Date.now(), ws };
  room.viewers.set(ws, viewer);
  viewerCountNotify(room);

  send(ws, {
    t: 'hello',
    state: ev.status,
    event: { slug: ev.slug, title: ev.title, currency: ev.currency, price: ev.price },
    count: getViewerCount(eventId),
    renditions: available,
    quality: rendition,
    preview: isPreview,
    serverTime: Date.now(),
  });

  if (ev.status === 'live' || ev.status === 'paused') {
    const ok = sendRingSnapshot(ws, room, rendition);
    if (ok) viewer.ready = true;
    else send(ws, { t: 'waiting', state: ev.status });
  }

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'quality') {
      const r = msg.r === 'low' ? 'low' : msg.r === 'high' ? 'high' : null;
      if (!r) return;
      viewer.rendition = r;
      viewer.ready = false;
      const sent = sendRingSnapshot(ws, room, r);
      viewer.ready = sent;
      send(ws, { t: 'quality', quality: r, available: Boolean(sent) });
    } else if (msg.t === 'ping') {
      send(ws, { t: 'pong', serverTime: Date.now(), state: db.events[eventId]?.status || 'ended' });
    }
  });

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('close', () => {
    room.viewers.delete(ws);
    viewerCountNotify(room);
    scheduleRoomCleanup(room);
  });
}

/* ------------------------------- heartbeat ------------------------------- */

const heartbeat = setInterval(() => {
  for (const room of rooms.values()) {
    for (const [ws, v] of [...room.viewers.entries()]) {
      if (ws.isAlive === false) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        room.viewers.delete(ws);
        viewerCountNotify(room);
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        /* ignore */
      }
      if (v.preview) {
        // preview sockets also need liveness
      }
    }
    if (room.broadcaster) {
      if (room.broadcaster.isAlive === false) {
        try {
          room.broadcaster.terminate();
        } catch {
          /* ignore */
        }
      } else {
        room.broadcaster.isAlive = false;
        try {
          room.broadcaster.ping();
        } catch {
          /* ignore */
        }
      }
    }
  }
}, 20000);
if (heartbeat.unref) heartbeat.unref();

export function getRoomViewers(eventId) {
  const room = rooms.get(eventId);
  if (!room) return [];
  return [...room.viewers.values()].map((v) => ({
    viewerId: v.viewerId,
    entId: v.entId,
    preview: v.preview,
    quality: v.rendition,
    connectedAt: v.connectedAt,
  }));
}
