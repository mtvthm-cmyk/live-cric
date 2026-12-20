import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, apiUpload, AdminEvent, formatDateTime, statusLabel } from '../lib/api';
import { useToast } from '../lib/toast';
import { Icon } from '../lib/icons';

type MediaItem = {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: 'video' | 'image';
  eventId: string | null;
  url: string;
  createdAt: string;
};

type Props = {
  eventId: string | null;
  onSelectEvent: (id: string | null) => void;
  onBack: () => void;
  onAuthLost: () => Promise<void>;
};

type LiveState = 'idle' | 'live' | 'paused';
type SourceKind = 'none' | 'screen' | 'media';

const HIGH_W = 1280;
const HIGH_H = 720;
const LOW_W = 640;
const LOW_H = 360;
const MAX_UPLOAD_MB = 300;

function wsUrl() {
  return `${window.location.protocol === 'https:' ? 'wss://' : 'ws://'}${window.location.host}`;
}

function pickRecorderMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm', 'video/mp4'];
  for (const m of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch {
      /* ignore */
    }
  }
  return '';
}

function drawContain(ctx: CanvasRenderingContext2D, el: HTMLVideoElement | HTMLImageElement | null, sw: number, sh: number) {
  const cw = ctx.canvas.width;
  const ch = ctx.canvas.height;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, cw, ch);
  if (!el || !sw || !sh) return;
  const scale = Math.min(cw / sw, ch / sh);
  const dw = sw * scale;
  const dh = sh * scale;
  ctx.drawImage(el, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
}

function humanSize(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtClock(sec: number) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

export function Studio({ eventId, onSelectEvent, onBack, onAuthLost }: Props) {
  const toast = useToast();

  const [events, setEvents] = useState<AdminEvent[]>([]);
  const [ev, setEv] = useState<AdminEvent | null>(null);
  const [media, setMedia] = useState<MediaItem[]>([]);
  const [activeMediaId, setActiveMediaId] = useState<string | null>(null);
  const [source, setSource] = useState<SourceKind>('none');
  const [live, setLive] = useState<LiveState>('idle');
  const [wsReady, setWsReady] = useState(false);
  const [viewers, setViewers] = useState(0);
  const [screenActive, setScreenActive] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [monitor, setMonitor] = useState(true);
  const [mediaPlaying, setMediaPlaying] = useState(false);
  const [mediaTime, setMediaTime] = useState(0);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [loop, setLoop] = useState(true);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [busy, setBusy] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const highCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lowCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const mediaVideoRef = useRef<HTMLVideoElement | null>(null);
  const mediaImgRef = useRef<HTMLImageElement | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const mediaListRef = useRef<MediaItem[]>([]);
  const sourceRef = useRef<SourceKind>('none');
  const activeMediaIdRef = useRef<string | null>(null);
  const monitorRef = useRef(true);
  const liveRef = useRef<LiveState>('idle');
  const evRef = useRef<AdminEvent | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recRef = useRef<{
    high: { rec: MediaRecorder; stream: MediaStream };
    low: { rec: MediaRecorder; stream: MediaStream };
  } | null>(null);
  const audioRef = useRef<{ ctx: AudioContext; dest: MediaStreamAudioDestinationNode; monitor: GainNode } | null>(null);
  const routedStreamsRef = useRef<WeakSet<MediaStream>>(new WeakSet());
  const mediaElNodeRef = useRef<MediaElementAudioSourceNode | null>(null);
  const pausedByBroadcastRef = useRef(false);
  const [audioGraphReady, setAudioGraphReady] = useState(false);

  // Keep refs in sync for use inside long-lived WS handlers and capture callbacks.
  mediaListRef.current = media;
  sourceRef.current = source;
  activeMediaIdRef.current = activeMediaId;
  monitorRef.current = monitor;
  liveRef.current = live;
  evRef.current = ev;

  const currentMedia = useMemo(() => media.find((m) => m.id === activeMediaId) || null, [media, activeMediaId]);

  function handleErr(e: unknown) {
    if (e instanceof ApiError) {
      if (e.status === 401 || e.code === 'UNAUTHORIZED' || e.code === 'MFA_REQUIRED') {
        onAuthLost();
        return;
      }
      toast.error(e.message);
      return;
    }
    toast.error(e instanceof Error ? e.message : 'Something went wrong.');
  }

  /* ------------------------------ data loading ----------------------------- */

  const loadEvent = async (id: string) => {
    try {
      const data = await api<{ event: AdminEvent }>(`/api/admin/events/${id}`);
      setEv(data.event);
      setViewers(data.event.stats.connected || 0);
    } catch (e) {
      handleErr(e);
    }
  };

  const loadMedia = async (id: string) => {
    try {
      const data = await api<any>(`/api/admin/media?eventId=${encodeURIComponent(id)}`);
      const list: MediaItem[] = Array.isArray(data) ? data : Array.isArray(data?.media) ? data.media : [];
      setMedia(list);
    } catch (e) {
      handleErr(e);
    }
  };

  useEffect(() => {
    if (!eventId) {
      api<{ events: AdminEvent[] }>('/api/admin/events')
        .then((d) => setEvents((d.events || []).filter((e) => !e.archived && e.status !== 'ended')))
        .catch(handleErr);
      return;
    }
    setEv(null);
    setMedia([]);
    setActiveMediaId(null);
    setSource('none');
    setLive('idle');
    pausedByBroadcastRef.current = false;
    loadEvent(eventId);
    loadMedia(eventId);
  }, [eventId]);

  // Poll event stats while the studio is open.
  useEffect(() => {
    if (!eventId) return;
    const t = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      api<{ event: AdminEvent }>(`/api/admin/events/${eventId}`)
        .then((d) => setEv((prev) => (prev ? { ...d.event, live: prev.live } : d.event)))
        .catch(() => {});
    }, 5000);
    return () => window.clearInterval(t);
  }, [eventId]);

  /* ------------------------------- relay socket ---------------------------- */

  useEffect(() => {
    if (!eventId) return;
    let closed = false;
    let attempts = 0;
    let retryTimer: number | undefined;
    let ws: WebSocket | null = null;

    const connect = () => {
      ws = new WebSocket(`${wsUrl()}/ws/studio?event=${encodeURIComponent(eventId)}&admin=1`);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      ws.onopen = () => {
        if (closed) return;
        attempts = 0;
        setWsReady(true);
        ws?.send(JSON.stringify({ t: 'ping' }));
      };
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') return;
        let msg: any;
        try {
          msg = JSON.parse(e.data);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (msg.t === 'studio-ready') {
          if (typeof msg.viewers === 'number') setViewers(msg.viewers);
          else if (msg.event && typeof msg.event.viewers === 'number') setViewers(msg.event.viewers);
          else if (msg.connected !== undefined) setViewers(Number(msg.connected) || 0);
        } else if (msg.t === 'viewers') {
          setViewers(Number(msg.connected) || 0);
        } else if (msg.t === 'superseded') {
          toast.error('This studio was opened in another tab or window. Streaming stopped here.');
          stopRecordersLocal();
          setLive('idle');
        } else if (msg.t === 'ended') {
          stopRecordersLocal();
          setLive('idle');
          toast.push('The broadcast has ended.', 'info');
          if (eventId) loadEvent(eventId);
        }
      };
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        if (closed) return;
        setWsReady(false);
        if (attempts < 8) {
          attempts += 1;
          retryTimer = window.setTimeout(connect, Math.min(5000, 1200 * attempts));
        }
      };
      ws.onerror = () => {};
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer) window.clearTimeout(retryTimer);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      if (wsRef.current === ws) wsRef.current = null;
    };
  }, [eventId]);

  // Heartbeat for the studio socket.
  useEffect(() => {
    if (!wsReady) return;
    const t = window.setInterval(() => {
      sendWs({ t: 'ping' });
    }, 20000);
    return () => window.clearInterval(t);
  }, [wsReady]);

  function sendWs(obj: unknown) {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  /* -------------------------------- audio graph ---------------------------- */

  function ensureAudio(): AudioContext {
    if (!audioRef.current) {
      const Ctor: typeof AudioContext = window.AudioContext || (window as any).webkitAudioContext;
      const ctx = new Ctor();
      const dest = ctx.createMediaStreamDestination();
      const gain = ctx.createGain();
      gain.gain.value = monitorRef.current ? 1 : 0;
      gain.connect(ctx.destination);
      audioRef.current = { ctx, dest, monitor: gain };
      setAudioGraphReady(true);
    }
    routeMediaElement();
    if (screenStreamRef.current) routeStreamAudio(screenStreamRef.current);
    applyAudioState();
    return audioRef.current.ctx;
  }

  function routeMediaElement() {
    const a = audioRef.current;
    const v = mediaVideoRef.current;
    if (!a || !v || mediaElNodeRef.current) return;
    try {
      const node = a.ctx.createMediaElementSource(v);
      node.connect(a.dest);
      node.connect(a.monitor);
      mediaElNodeRef.current = node;
    } catch {
      /* element already connected or unsupported */
    }
  }

  function routeStreamAudio(stream: MediaStream) {
    const a = audioRef.current;
    if (!a) return;
    if (routedStreamsRef.current.has(stream)) return;
    const tracks = stream.getAudioTracks();
    if (!tracks.length) return;
    try {
      const src = a.ctx.createMediaStreamSource(new MediaStream(tracks));
      src.connect(a.dest);
      src.connect(a.monitor);
      routedStreamsRef.current.add(stream);
    } catch {
      /* ignore */
    }
  }

  function applyAudioState() {
    const hasGraph = Boolean(audioRef.current);
    const mv = mediaVideoRef.current;
    if (mv) mv.muted = hasGraph ? false : !monitorRef.current;
    if (audioRef.current) audioRef.current.monitor.gain.value = monitorRef.current ? 1 : 0;
    const sv = screenVideoRef.current;
    if (sv) sv.muted = hasGraph ? true : !monitorRef.current;
  }

  useEffect(() => {
    applyAudioState();
  }, [monitor, source, activeMediaId, live]);

  /* --------------------------------- capture ------------------------------- */

  const drawOnce = () => {
    const hc = highCanvasRef.current;
    const lc = lowCanvasRef.current;
    if (!hc || !lc) return;
    const hctx = hc.getContext('2d', { alpha: false });
    const lctx = lc.getContext('2d', { alpha: false });
    if (!hctx || !lctx) return;
    let el: HTMLVideoElement | HTMLImageElement | null = null;
    let sw = 0;
    let sh = 0;
    const s = sourceRef.current;
    if (s === 'screen') {
      const v = screenVideoRef.current;
      if (v && v.readyState >= 2 && v.videoWidth) {
        el = v;
        sw = v.videoWidth;
        sh = v.videoHeight;
      }
    } else if (s === 'media') {
      const item = mediaListRef.current.find((m) => m.id === activeMediaIdRef.current);
      if (item?.kind === 'video') {
        const v = mediaVideoRef.current;
        if (v && v.readyState >= 2 && v.videoWidth) {
          el = v;
          sw = v.videoWidth;
          sh = v.videoHeight;
        }
      } else if (item?.kind === 'image') {
        const img = mediaImgRef.current;
        if (img && img.complete && img.naturalWidth) {
          el = img;
          sw = img.naturalWidth;
          sh = img.naturalHeight;
        }
      }
    }
    drawContain(hctx, el, sw, sh);
    drawContain(lctx, el, sw, sh);
  };

  useEffect(() => {
    if (!eventId) return;
    let raf = 0;
    const rafLoop = () => {
      drawOnce();
      raf = requestAnimationFrame(rafLoop);
    };
    raf = requestAnimationFrame(rafLoop);
    // Background tabs pause rAF; keep the broadcast moving with a timer fallback.
    // (Tabs that are playing audio are exempt from aggressive timer throttling.)
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') drawOnce();
    }, 33);
    return () => {
      cancelAnimationFrame(raf);
      window.clearInterval(timer);
    };
  }, [eventId]);

  async function previewScreen() {
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 30, max: 60 } },
          audio: true,
        });
      } catch (err) {
        const e = err as Error;
        if (e.name === 'NotAllowedError' || e.name === 'AbortError') return;
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      }
      attachScreenStream(stream);
      toast.ok(
        stream.getAudioTracks().length
          ? 'Screen captured with system audio. Preview is on the stage.'
          : 'Screen captured. This browser/OS did not provide a system-audio track (share "tab audio" where offered).'
      );
    } catch (err) {
      const e = err as Error;
      if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') {
        toast.error(`Screen capture was not available: ${e.message}`);
      }
    }
  }

  function attachScreenStream(stream: MediaStream) {
    const old = screenStreamRef.current;
    if (old && old !== stream) old.getTracks().forEach((t) => t.stop());
    screenStreamRef.current = stream;
    const v = screenVideoRef.current;
    if (v) {
      v.srcObject = stream;
      v.play().catch(() => {});
    }
    setScreenActive(true);
    setSource('screen');
    // Preview audio and hook the stream into the audio graph if it already exists.
    if (audioRef.current) {
      routeStreamAudio(stream);
      applyAudioState();
    } else if (v) {
      v.muted = !monitorRef.current;
    }
    for (const track of stream.getTracks()) {
      track.addEventListener('ended', () => onScreenShareEnded());
    }
  }

  function onScreenShareEnded() {
    const stillLive = streamHasLiveVideo(screenStreamRef.current);
    if (stillLive) return;
    setScreenActive(false);
    if (sourceRef.current === 'screen') {
      setSource('none');
      toast.push('Screen sharing ended. Viewers see a standby screen until you choose another source.', 'info');
    }
  }

  function streamHasLiveVideo(stream: MediaStream | null) {
    if (!stream) return false;
    return stream.getVideoTracks().some((t) => t.readyState === 'live');
  }

  /* --------------------------------- media --------------------------------- */

  useEffect(() => {
    const item = mediaListRef.current.find((m) => m.id === activeMediaId) || null;
    const v = mediaVideoRef.current;
    const img = mediaImgRef.current;
    if (!v || !img) return;
    if (!item) {
      v.pause();
      v.removeAttribute('src');
      v.load();
      img.removeAttribute('src');
      setMediaPlaying(false);
      setMediaDuration(0);
      setMediaTime(0);
      return;
    }
    if (item.kind === 'video') {
      img.removeAttribute('src');
      if (v.getAttribute('src') !== item.url) {
        v.src = item.url;
        v.load();
      }
      const p = v.play();
      if (p) {
        p.then(() => setMediaPlaying(true)).catch(() => setMediaPlaying(false));
      }
    } else {
      v.pause();
      v.removeAttribute('src');
      v.load();
      if (img.getAttribute('src') !== item.url) img.src = item.url;
      setMediaPlaying(false);
      setMediaDuration(0);
      setMediaTime(0);
    }
    applyAudioState();
  }, [activeMediaId, source]);

  useEffect(() => {
    const v = mediaVideoRef.current;
    if (v) v.loop = loop;
  }, [loop]);

  useEffect(() => {
    const t = window.setInterval(() => {
      if (sourceRef.current !== 'media') return;
      const item = mediaListRef.current.find((m) => m.id === activeMediaIdRef.current);
      if (!item || item.kind !== 'video') return;
      const v = mediaVideoRef.current;
      if (!v) return;
      setMediaTime(v.currentTime || 0);
      setMediaDuration(Number.isFinite(v.duration) ? v.duration : 0);
      setMediaPlaying(!v.paused);
    }, 200);
    return () => window.clearInterval(t);
  }, []);

  function showMedia(item: MediaItem) {
    setActiveMediaId(item.id);
    setSource('media');
  }

  function toggleMediaPlay() {
    const v = mediaVideoRef.current;
    const item = currentMedia;
    if (!v || !item || item.kind !== 'video') return;
    if (v.paused) {
      v.play()
        .then(() => setMediaPlaying(true))
        .catch(() => {});
    } else {
      v.pause();
      setMediaPlaying(false);
    }
  }

  function seekMedia(sec: number) {
    const v = mediaVideoRef.current;
    if (!v) return;
    if (Number.isFinite(sec)) v.currentTime = sec;
  }

  async function onUploadFiles(files: FileList | null) {
    if (!files || files.length === 0 || !eventId) return;
    setUploading(true);
    try {
      const added: MediaItem[] = [];
      for (const file of Array.from(files)) {
        if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
          toast.error(`${file.name} is larger than ${MAX_UPLOAD_MB} MB.`);
          continue;
        }
        const res = await apiUpload<{ media: MediaItem }>(`/api/admin/media?eventId=${encodeURIComponent(eventId)}`, file, file.name);
        if (res && res.media) added.push(res.media);
      }
      if (added.length) {
        setMedia((prev) => [...added, ...prev]);
        toast.ok(added.length === 1 ? `Uploaded ${added[0].name}.` : `Uploaded ${added.length} files.`);
      }
    } catch (e) {
      handleErr(e);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function deleteMedia(item: MediaItem) {
    if (!window.confirm(`Delete "${item.name}"? This cannot be undone.`)) return;
    try {
      await api(`/api/admin/media/${item.id}`, { method: 'DELETE' });
      setMedia((prev) => prev.filter((m) => m.id !== item.id));
      if (activeMediaId === item.id) {
        setActiveMediaId(null);
        if (source === 'media') setSource('none');
      }
      toast.ok('Media deleted.');
    } catch (e) {
      handleErr(e);
    }
  }

  /* ------------------------------- broadcast ------------------------------- */

  function stopRecordersLocal() {
    const r = recRef.current;
    recRef.current = null;
    if (!r) return;
    for (const entry of [r.high, r.low]) {
      try {
        if (entry.rec.state !== 'inactive') entry.rec.stop();
      } catch {
        /* ignore */
      }
      entry.stream.getVideoTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          /* ignore */
        }
      });
    }
  }

  async function startBroadcast() {
    if (!ev) return;
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      toast.error('Not connected to the broadcast relay yet. Wait a moment and try again.');
      return;
    }
    if (source === 'screen' && !screenActive) {
      toast.error('Share your screen again — the previous share has ended.');
      return;
    }
    if (source === 'media' && !currentMedia) {
      toast.error('Pick an uploaded image or video first.');
      return;
    }
    if (source === 'none') {
      toast.error('Choose a screen share or an uploaded image/video before going live.');
      return;
    }
    const hc = highCanvasRef.current;
    const lc = lowCanvasRef.current;
    if (!hc || !lc) return;
    setBusy(true);
    try {
      const mime = pickRecorderMime();
      if (!mime) throw new Error('This browser cannot record video for live broadcasting. Use a recent version of Chrome, Edge, Firefox or Safari.');

      const ctx = ensureAudio();
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }
      const a = audioRef.current;
      if (!a) throw new Error('Audio pipeline could not start.');
      const audioTrack = a.dest.stream.getAudioTracks()[0];

      stopRecordersLocal();
      drawOnce();

      const highStream = hc.captureStream(30);
      const lowStream = lc.captureStream(30);
      if (audioTrack) {
        highStream.addTrack(audioTrack);
        lowStream.addTrack(audioTrack);
      }

      const makeRecorder = (stream: MediaStream, rIdx: number, bps: number) => {
        const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bps, audioBitsPerSecond: 128000 });
        let first = true;
        rec.ondataavailable = (e) => {
          if (!e.data || e.data.size === 0) return;
          const ws = wsRef.current;
          if (!ws || ws.readyState !== WebSocket.OPEN) return;
          const kind = first ? 0 : 1;
          e.data
            .arrayBuffer()
            .then((ab) => {
              const bytes = new Uint8Array(ab);
              const frame = new Uint8Array(bytes.length + 2);
              frame[0] = rIdx;
              frame[1] = kind;
              frame.set(bytes, 2);
              first = false;
              const w = wsRef.current;
              if (w && w.readyState === WebSocket.OPEN) w.send(frame);
            })
            .catch(() => {});
        };
        sendWs({ t: 'init', r: rIdx === 0 ? 'high' : 'low', mime });
        rec.start(400);
        return rec;
      };

      const recHigh = makeRecorder(highStream, 0, 2600000);
      const recLow = makeRecorder(lowStream, 1, 700000);

      recRef.current = {
        high: { rec: recHigh, stream: highStream },
        low: { rec: recLow, stream: lowStream },
      };

      sendWs({ t: 'start' });
      if (ev.status === 'paused') sendWs({ t: 'resume' });
      setLive('live');
      toast.ok(ev.status === 'live' || ev.status === 'paused' ? 'You are streaming again. Viewers have your signal.' : 'You are live now. Viewers with access are receiving your stream.');
      if (eventId) loadEvent(eventId);
    } catch (e) {
      stopRecordersLocal();
      handleErr(e);
    } finally {
      setBusy(false);
    }
  }

  function pauseBroadcast() {
    const r = recRef.current;
    if (!r) {
      // Local capture was lost; ask the relay to pause for viewers.
      sendWs({ t: 'pause' });
      setLive('paused');
      return;
    }
    try {
      if (r.high.rec.state === 'recording') r.high.rec.pause();
      if (r.low.rec.state === 'recording') r.low.rec.pause();
    } catch {
      /* ignore */
    }
    const v = mediaVideoRef.current;
    pausedByBroadcastRef.current = Boolean(v && !v.paused);
    if (source === 'media' && v && !v.paused) v.pause();
    sendWs({ t: 'pause' });
    setLive('paused');
    toast.push('Broadcast paused. Viewers see a pause screen.', 'info');
  }

  function resumeBroadcast() {
    const r = recRef.current;
    if (!r) {
      startBroadcast();
      return;
    }
    try {
      if (r.high.rec.state === 'paused') r.high.rec.resume();
      if (r.low.rec.state === 'paused') r.low.rec.resume();
    } catch {
      /* ignore */
    }
    if (pausedByBroadcastRef.current) {
      pausedByBroadcastRef.current = false;
      const v = mediaVideoRef.current;
      if (source === 'media' && v) v.play().catch(() => {});
    }
    sendWs({ t: 'resume' });
    setLive('live');
    toast.ok('Broadcast resumed.');
  }

  async function endBroadcast() {
    setConfirmEnd(false);
    setBusy(true);
    try {
      sendWs({ t: 'end' });
      stopRecordersLocal();
      setLive('idle');
      toast.ok('Broadcast ended. Every viewer was disconnected.');
      if (eventId) await loadEvent(eventId);
    } catch (e) {
      handleErr(e);
    } finally {
      setBusy(false);
    }
  }

  // Release devices when leaving the studio or switching events.
  useEffect(() => {
    return () => {
      stopRecordersLocal();
      const s = screenStreamRef.current;
      if (s) s.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = null;
    };
  }, [eventId]);

  /* ---------------------------------- render ------------------------------- */

  if (!eventId) {
    return (
      <div className="stack">
        <div className="section-head">
          <div>
            <h2 className="section-title">Choose an event to broadcast</h2>
            <p className="section-sub">Open the studio for a scheduled, live or paused event. You can also start an event directly from here.</p>
          </div>
          <button className="btn btn-ghost" onClick={onBack}>
            Back to events
          </button>
        </div>
        {events.length === 0 ? (
          <div className="card empty-state">
            <Icon name="broadcast" size={26} />
            <p>No open events yet. Create one from the Events page, then return here to go live.</p>
            <button className="btn btn-primary" onClick={onBack}>
              Go to Events
            </button>
          </div>
        ) : (
          <div className="studio-grid">
            {events.map((e) => (
              <div className="card" key={e.id}>
                <div className="row spread">
                  <span className={`badge badge-${e.status}`}>{statusLabel(e.status)}</span>
                  <span className="muted mono">{formatDateTime(e.startsAt)}</span>
                </div>
                <h3 className="card-title">{e.title}</h3>
                <p className="card-sub clamp-2">{e.description || 'No description.'}</p>
                <button className="btn btn-primary btn-block" onClick={() => onSelectEvent(e.id)}>
                  <Icon name="broadcast" size={16} />
                  Open Studio
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  const eventStatus = ev?.status || 'scheduled';
  const canGoLive = source === 'screen' ? screenActive : source === 'media' ? Boolean(currentMedia) : false;
  const isCasting = live === 'live' && Boolean(recRef.current);
  const isPausedLocally = live === 'paused';

  return (
    <div className="stack studio">
      <div className="section-head">
        <div>
          <button className="btn btn-ghost btn-sm" onClick={onBack}>
            ← All events
          </button>
          <h2 className="section-title">{ev ? ev.title : 'Loading event…'}</h2>
          <p className="section-sub">
            {ev ? (
              <>
                <span className={`badge badge-${eventStatus}`}>{statusLabel(eventStatus)}</span>{' '}
                <span className="muted">{formatDateTime(ev.startsAt)}</span>
              </>
            ) : (
              ' '
            )}
          </p>
        </div>
        <div className="row">
          <span className="pill-live">
            <span className={`dot ${live === 'live' ? 'dot-live' : live === 'paused' ? 'dot-warn' : ''}`} />
            {live === 'live' ? 'LIVE' : live === 'paused' ? 'PAUSED' : 'OFF AIR'}
          </span>
          <span className="pill-eye" title="Connected viewers right now">
            <Icon name="eye" size={15} />
            {viewers}
          </span>
          <span className="pill-conn" title="Relay connection">
            <span className={`dot ${wsReady ? 'dot-ok' : 'dot-off'}`} />
            {wsReady ? 'Relay ready' : 'Connecting…'}
          </span>
        </div>
      </div>

      <div className="studio-cols">
        <div className="stack">
          <div className="stage">
            <video ref={screenVideoRef} className={source === 'screen' ? '' : 'hidden'} playsInline muted />
            <video ref={mediaVideoRef} className={source === 'media' && currentMedia?.kind === 'video' ? '' : 'hidden'} playsInline />
            <img ref={mediaImgRef} className={source === 'media' && currentMedia?.kind === 'image' ? 'stage-img' : 'hidden'} alt="" />
            {(source === 'none' || (source === 'media' && !currentMedia)) && (
              <div className="empty">
                <div>
                  <Icon name="screen" size={30} />
                  <p style={{ margin: '8px 0 4px', fontWeight: 650 }}>Stage is empty</p>
                  <p className="muted" style={{ fontSize: 13 }}>
                    Share your screen or pick an uploaded image/video to see it here before going live.
                  </p>
                </div>
              </div>
            )}
            <div className="stage-overlay">
              {source === 'screen' && screenActive && <span className="pill">SCREEN · LIVE PREVIEW</span>}
              {source === 'media' && currentMedia && (
                <span className="pill">
                  {currentMedia.kind === 'image' ? 'IMAGE' : 'VIDEO'} · {currentMedia.name}
                </span>
              )}
            </div>
          </div>

          <div className="card studio-controls">
            {!isCasting && !isPausedLocally && (
              <div className="row wrap">
                {eventStatus === 'live' || eventStatus === 'paused' ? (
                  <span className="hint">This event shows as {statusLabel(eventStatus)} on the relay, but no capture is running here. Start below to send your signal.</span>
                ) : (
                  <span className="hint">Pick a source, preview it on the stage, then go live. Viewers only see the stage.</span>
                )}
                <div className="spacer" />
                <label className="toggle">
                  <input type="checkbox" checked={monitor} onChange={(e) => setMonitor(e.target.checked)} />
                  <span>Monitor audio</span>
                </label>
              </div>
            )}
            <div className="row wrap">
              <button className="btn btn-secondary" onClick={previewScreen} disabled={busy}>
                <Icon name="screen" size={16} />
                {screenActive ? 'Change screen' : 'Screen or window'}
              </button>
              <button className="btn btn-secondary" onClick={() => fileInputRef.current?.click()} disabled={uploading || busy}>
                <Icon name="upload" size={16} />
                {uploading ? 'Uploading…' : 'Upload image / video'}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,video/quicktime"
                multiple
                className="hidden"
                onChange={(e) => onUploadFiles(e.target.files)}
              />
              <div className="spacer" />
              {live === 'idle' && (
                <button className="btn btn-primary btn-lg" onClick={startBroadcast} disabled={busy || !canGoLive || !wsReady}>
                  <Icon name="broadcast" size={17} />
                  {eventStatus === 'paused' ? 'Resume streaming' : eventStatus === 'live' ? 'Send signal' : 'Go Live'}
                </button>
              )}
              {isCasting && (
                <>
                  <button className="btn btn-warn" onClick={pauseBroadcast} disabled={busy}>
                    Pause broadcast
                  </button>
                  <button className="btn btn-danger" onClick={() => setConfirmEnd(true)} disabled={busy}>
                    End broadcast
                  </button>
                </>
              )}
              {isPausedLocally && (
                <>
                  <button className="btn btn-primary" onClick={resumeBroadcast} disabled={busy}>
                    Resume broadcast
                  </button>
                  <button className="btn btn-danger" onClick={() => setConfirmEnd(true)} disabled={busy}>
                    End broadcast
                  </button>
                </>
              )}
            </div>
            {!canGoLive && live === 'idle' && (
              <p className="hint">Choose a source above to enable going live.</p>
            )}
            {!wsReady && <p className="hint">Connecting to the relay — the Go Live button unlocks in a moment.</p>}
            <div className="row wrap">
              <label className="toggle">
                <input type="checkbox" checked={monitor} onChange={(e) => setMonitor(e.target.checked)} />
                <span>Monitor audio</span>
              </label>
              <span className="hint">Monitoring plays your own mix locally only; viewers never receive it twice.</span>
            </div>
          </div>

          <div className="card">
            <h3 className="card-title">Instantly switch what viewers see</h3>
            <p className="card-sub">Switching happens live, on air — the same content appears for every viewer at once.</p>
            <div className="row wrap">
              <button className={`source-chip ${source === 'screen' ? 'active' : ''}`} onClick={() => { if (screenActive) setSource('screen'); else previewScreen(); }}>
                <Icon name="screen" size={15} />
                Screen / window
                {source === 'screen' && <span className="source-live-dot" />}
              </button>
              {media.slice(0, 4).map((m) => (
                <button key={m.id} className={`source-chip ${source === 'media' && activeMediaId === m.id ? 'active' : ''}`} onClick={() => showMedia(m)} title={m.name}>
                  <Icon name={m.kind === 'video' ? 'broadcast' : 'image'} size={15} />
                  <span className="clamp-1">{m.name}</span>
                </button>
              ))}
              {media.length === 0 && <span className="hint">Uploaded images and videos will be one click away here.</span>}
            </div>
            {source === 'media' && currentMedia?.kind === 'video' && (
              <div className="media-transport">
                <button className="btn btn-secondary btn-sm" onClick={toggleMediaPlay} aria-label={mediaPlaying ? 'Pause video' : 'Play video'}>
                  {mediaPlaying ? 'Pause' : 'Play'}
                </button>
                <span className="mono muted">{fmtClock(mediaTime)}</span>
                <input
                  type="range"
                  className="grow"
                  min={0}
                  max={Math.max(1, mediaDuration)}
                  step={0.1}
                  value={Math.min(mediaTime, Math.max(1, mediaDuration))}
                  onChange={(e) => seekMedia(Number(e.target.value))}
                />
                <span className="mono muted">{fmtClock(mediaDuration)}</span>
                <label className="toggle">
                  <input type="checkbox" checked={loop} onChange={(e) => setLoop(e.target.checked)} />
                  <span>Loop</span>
                </label>
              </div>
            )}
            {source === 'media' && currentMedia?.kind === 'image' && (
              <p className="hint">Still image is on air. Insert a video or switch back to your screen at any moment.</p>
            )}
          </div>
        </div>

        <div className="stack">
          <div className="card">
            <div className="row spread">
              <h3 className="card-title">Media library</h3>
              <button className="btn btn-ghost btn-sm" onClick={() => fileInputRef.current?.click()} disabled={uploading}>
                <Icon name="upload" size={15} />
                Upload
              </button>
            </div>
            {media.length === 0 ? (
              <p className="hint">No uploads yet. Add PNG, JPG, WEBP, GIF images or MP4 / WEBM / MOV videos (up to {MAX_UPLOAD_MB} MB each).</p>
            ) : (
              <div className="media-list">
                {media.map((m) => (
                  <div className={`media-item ${activeMediaId === m.id && source === 'media' ? 'active' : ''}`} key={m.id}>
                    <button className="media-thumb" onClick={() => showMedia(m)} title="Put on air">
                      {m.kind === 'image' ? <img src={m.url} alt="" /> : <video src={m.url} muted playsInline preload="metadata" />}
                    </button>
                    <div className="media-info">
                      <div className="media-name clamp-1" title={m.name}>{m.name}</div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {m.kind === 'image' ? 'Image' : 'Video'} · {humanSize(m.size)}
                      </div>
                    </div>
                    <div className="row">
                      <button className="btn btn-secondary btn-sm" onClick={() => showMedia(m)}>
                        {activeMediaId === m.id && source === 'media' ? 'On air' : 'Show'}
                      </button>
                      <button className="btn btn-ghost btn-sm" onClick={() => deleteMedia(m)} aria-label="Delete media">
                        <Icon name="trash" size={15} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {ev?.links?.event && (
            <div className="card">
              <h3 className="card-title">Share</h3>
              <div className="stack-sm">
                <div className="field">
                  <label>Viewer event link</label>
                  <div className="copy-row">
                    <input className="input" readOnly value={ev.links.event} onFocus={(e) => e.currentTarget.select()} />
                    <button
                      className="btn btn-secondary"
                      onClick={() => {
                        navigator.clipboard?.writeText(ev.links.event).then(() => toast.ok('Copied event link.')).catch(() => {});
                      }}
                    >
                      <Icon name="link" size={15} />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          <div className="card standby-card">
            <div className="row">
              <Icon name="clock" size={18} />
              <span className="muted" style={{ fontSize: 13 }}>
                Keep this studio tab open while broadcasting. You can switch to other apps or tabs to share them — your browser
                may slow down background tabs on low-power devices, so keep this window visible if playback stutters.
              </span>
            </div>
          </div>
        </div>
      </div>

      <canvas ref={highCanvasRef} width={HIGH_W} height={HIGH_H} className="hidden" />
      <canvas ref={lowCanvasRef} width={LOW_W} height={LOW_H} className="hidden" />

      {confirmEnd && (
        <div className="modal-wrap" role="dialog" aria-modal="true">
          <div className="modal">
            <h3>End this broadcast?</h3>
            <p className="muted">
              Every viewer will be disconnected immediately and the event will be marked as ended. Revenue and access records stay intact.
              This cannot be undone.
            </p>
            <div className="row end">
              <button className="btn btn-secondary" onClick={() => setConfirmEnd(false)}>
                Cancel
              </button>
              <button className="btn btn-danger" onClick={endBroadcast} disabled={busy}>
                End broadcast now
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
