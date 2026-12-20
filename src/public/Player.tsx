import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { Icon } from '../lib/icons';

type PlayerProps = {
  slug: string;
  onCount: (n: number) => void;
  onAccessLost: () => void;
};

type Phase = 'connecting' | 'ready' | 'ended' | 'error';
type QualityChoice = 'auto' | 'high' | 'low';

function wsBase() {
  return `${window.location.protocol === 'https:' ? 'wss://' : 'ws://'}${window.location.host}`;
}

function pickAutoRendition(renditions: string[]): string {
  const small = window.innerWidth < 760 || Boolean((navigator as any).connection?.saveData);
  if (small && renditions.includes('low')) return 'low';
  if (renditions.includes('high')) return 'high';
  return renditions[0] || 'high';
}

export function LivePlayer({ slug, onCount, onAccessLost }: PlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);

  const [phase, setPhase] = useState<Phase>('connecting');
  const [serverState, setServerState] = useState<string>('live');
  const [message, setMessage] = useState('');
  const [renditions, setRenditions] = useState<string[]>([]);
  const [activeQ, setActiveQ] = useState<string>('');
  const [quality, setQuality] = useState<QualityChoice>('auto');
  const [volume, setVolume] = useState<number>(() => {
    const raw = window.localStorage.getItem('pub:vol');
    const n = raw === null ? NaN : Number(raw);
    return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 1;
  });
  const [muted, setMuted] = useState<boolean>(() => window.localStorage.getItem('pub:muted') === '1');
  const [isFs, setIsFs] = useState(false);
  const [hasPip, setHasPip] = useState(false);

  const qualityRef = useRef<QualityChoice>('auto');
  const wsSendRef = useRef<(o: unknown) => void>(() => {});
  const onCountRef = useRef(onCount);
  const onAccessLostRef = useRef(onAccessLost);
  onCountRef.current = onCount;
  onAccessLostRef.current = onAccessLost;

  /* ------------------------------ media pipeline --------------------------- */

  useEffect(() => {
    const v = videoRef.current;
    if (v) {
      v.volume = volume;
      v.muted = muted;
    }
    try {
      window.localStorage.setItem('pub:vol', String(volume));
      window.localStorage.setItem('pub:muted', muted ? '1' : '0');
    } catch {
      /* storage may be unavailable in private mode */
    }
  }, [volume, muted]);

  useEffect(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | undefined;
    let pingTimer: number | undefined;
    let retries = 0;
    let session = 0;
    let ms: MediaSource | null = null;
    let sb: SourceBuffer | null = null;
    let objUrl = '';
    let mimeType = '';
    let ended = false;
    const queue: ArrayBuffer[] = [];

    function fail(msg: string) {
      setMessage(msg);
      setPhase('error');
    }

    function streamError(reason: string) {
      // Recover by rebuilding the MSE pipeline from a fresh snapshot.
      if (closed || ended) return;
      if (retries >= 6) {
        fail(`Playback could not recover (${reason}). Reload the page to try again.`);
        return;
      }
      retries += 1;
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
    }

    function trimBuffer() {
      const v = videoRef.current;
      if (!sb || !v || sb.updating) return;
      const b = sb.buffered;
      if (!b.length) return;
      const start = b.start(0);
      const keepFrom = Math.max(start + 0.1, v.currentTime - 6);
      if (keepFrom > start + 1) {
        try {
          sb.remove(start, keepFrom);
        } catch {
          /* ignore */
        }
      }
    }

    function flush() {
      if (!sb || !ms || ms.readyState !== 'open' || sb.updating) return;
      // Bound memory: drop data well behind the play head.
      if (sb.buffered.length > 0) {
        const v = videoRef.current;
        if (v) {
          const start = sb.buffered.start(0);
          if (v.currentTime - start > 30) {
            trimBuffer();
            return;
          }
        }
      }
      const next = queue.shift();
      if (!next) {
        if (ended && sb && !sb.updating) {
          try {
            if (ms.readyState === 'open' && queue.length === 0) ms.endOfStream();
          } catch {
            /* ignore */
          }
        }
        return;
      }
      try {
        sb.appendBuffer(next);
      } catch (err) {
        const name = (err as DOMException)?.name;
        if (name === 'QuotaExceededError') {
          queue.unshift(next);
          trimBuffer();
        } else {
          streamError('append-failed');
        }
      }
    }

    function resetPipeline(mime: string) {
      session += 1;
      const mySession = session;
      queue.length = 0;
      sb = null;
      ended = false;
      const v = videoRef.current;
      if (ms) {
        try {
          ms = null;
        } catch {
          /* ignore */
        }
      }
      if (v) {
        try {
          v.pause();
          v.removeAttribute('src');
          v.load();
        } catch {
          /* ignore */
        }
      }
      if (objUrl) {
        try {
          URL.revokeObjectURL(objUrl);
        } catch {
          /* ignore */
        }
        objUrl = '';
      }
      if (!mime || typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(mime)) {
        fail('Your browser cannot play this live stream format. Try a recent Chrome, Edge, Firefox or Safari.');
        return;
      }
      mimeType = mime;
      ms = new MediaSource();
      objUrl = URL.createObjectURL(ms);
      ms.addEventListener(
        'sourceopen',
        () => {
          if (closed || mySession !== session || !ms) return;
          let buffer: SourceBuffer;
          try {
            buffer = ms.addSourceBuffer(mimeType);
          } catch {
            streamError('source-buffer-add');
            return;
          }
          sb = buffer;
          buffer.addEventListener('updateend', () => flush());
          buffer.addEventListener('error', () => streamError('source-buffer-error'));
          flush();
          const vid = videoRef.current;
          if (vid) {
            const p = vid.play();
            if (p) p.catch(() => {});
          }
        },
        { once: true }
      );
      if (v) {
        v.src = objUrl;
        const p = v.play();
        if (p) p.catch(() => {});
      }
    }

    function onBinary(ab: ArrayBuffer) {
      if (ab.byteLength === 0) return;
      queue.push(ab);
      if (queue.length > 600) queue.splice(0, queue.length - 600);
      flush();
    }

    function applyState(state: string, reason?: string) {
      if (state === 'ended') {
        setServerState('ended');
        setPhase('ended');
        ended = true;
        return;
      }
      if (state === 'paused') {
        setServerState('paused');
        return;
      }
      if (state === 'live') {
        setServerState('live');
      }
      if (state === 'scheduled') {
        setServerState('scheduled');
      }
      if (reason === 'source-offline') {
        setServerState('paused');
      }
    }

    function handleJson(msg: any) {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.t) {
        case 'hello': {
          const list: string[] = Array.isArray(msg.renditions) ? msg.renditions : [];
          setRenditions(list);
          if (msg.quality) setActiveQ(String(msg.quality));
          if (typeof msg.count === 'number') onCountRef.current(msg.count);
          applyState(String(msg.state || 'live'));
          if (msg.state === 'scheduled') {
            setMessage('The broadcast has not started yet.');
            setPhase('connecting');
          } else {
            setMessage('');
          }
          if (qualityRef.current === 'auto' && list.length > 0) {
            const pref = pickAutoRendition(list);
            if (pref && pref !== msg.quality) {
              wsSendRef.current({ t: 'quality', r: pref });
            }
          }
          break;
        }
        case 'reset': {
          if (msg.r) setActiveQ(String(msg.r));
          resetPipeline(String(msg.mime || ''));
          break;
        }
        case 'state': {
          applyState(String(msg.state || ''), msg.reason ? String(msg.reason) : undefined);
          break;
        }
        case 'count': {
          if (typeof msg.n === 'number') onCountRef.current(msg.n);
          break;
        }
        case 'waiting': {
          setServerState(String(msg.state || 'live'));
          break;
        }
        case 'quality': {
          if (msg.quality) setActiveQ(String(msg.quality));
          break;
        }
        case 'revoked': {
          closed = true;
          try {
            ws?.close();
          } catch {
            /* ignore */
          }
          onAccessLostRef.current();
          break;
        }
        case 'end': {
          ended = true;
          setServerState('ended');
          setPhase('ended');
          break;
        }
        default:
          break;
      }
    }

    async function connectWs() {
      try {
        const tok = await api<{ token: string }>(`/api/public/events/${encodeURIComponent(slug)}/watch-token`);
        if (closed) return;
        const q = qualityRef.current;
        const qs = q === 'auto' ? '' : `&q=${q}`;
        const socket = new WebSocket(`${wsBase()}/ws/watch?token=${encodeURIComponent(tok.token)}${qs}`);
        ws = socket;
        socket.binaryType = 'arraybuffer';
        wsSendRef.current = (o: unknown) => {
          try {
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(o));
          } catch {
            /* ignore */
          }
        };
        socket.onopen = () => {
          retries = 0;
          if (pingTimer) window.clearInterval(pingTimer);
          pingTimer = window.setInterval(() => {
            try {
              if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'ping' }));
            } catch {
              /* ignore */
            }
          }, 20000);
        };
        socket.onmessage = (ev) => {
          if (closed) return;
          if (typeof ev.data === 'string') {
            let parsed: any;
            try {
              parsed = JSON.parse(ev.data);
            } catch {
              return;
            }
            handleJson(parsed);
          } else if (ev.data instanceof ArrayBuffer) {
            onBinary(ev.data);
          }
        };
        socket.onclose = () => {
          if (pingTimer) window.clearInterval(pingTimer);
          pingTimer = undefined;
          if (closed) return;
          if (ended) return;
          if (ws === socket) ws = null;
          if (retries >= 8) {
            fail('The live connection was lost. Check your internet connection and reload the page.');
            return;
          }
          retries += 1;
          setPhase('connecting');
          retryTimer = window.setTimeout(() => {
            connectWs();
          }, Math.min(4000, 700 * retries));
        };
        socket.onerror = () => {};
      } catch (e) {
        if (closed) return;
        if (e instanceof ApiError) {
          if (e.code === 'PAYMENT_REQUIRED' || e.code === 'NOT_AVAILABLE' || e.status === 403 || e.status === 404) {
            onAccessLostRef.current();
            return;
          }
          if (e.code === 'EVENT_ENDED') {
            ended = true;
            setServerState('ended');
            setPhase('ended');
            return;
          }
          if (e.code === 'NOT_STARTED') {
            setServerState('scheduled');
            setPhase('connecting');
            setMessage('The broadcast has not started yet. This page updates automatically.');
            retryTimer = window.setTimeout(() => connectWs(), 5000);
            return;
          }
        }
        if (retries >= 6) {
          fail('Could not connect to the live stream. Reload the page to try again.');
          return;
        }
        retries += 1;
        retryTimer = window.setTimeout(() => connectWs(), 1500 * retries);
      }
    }

    // Browsers that use a different stream format can still catch errors here.
    const v = videoRef.current;
    const onVideoError = () => {
      if (!closed && !ended) streamError('video-error');
    };
    v?.addEventListener('error', onVideoError);

    connectWs();

    return () => {
      closed = true;
      v?.removeEventListener('error', onVideoError);
      if (retryTimer) window.clearTimeout(retryTimer);
      if (pingTimer) window.clearInterval(pingTimer);
      wsSendRef.current = () => {};
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      if (v) {
        try {
          v.pause();
          v.removeAttribute('src');
          v.load();
        } catch {
          /* ignore */
        }
      }
      if (objUrl) {
        try {
          URL.revokeObjectURL(objUrl);
        } catch {
          /* ignore */
        }
      }
      ms = null;
      sb = null;
    };
  }, [slug]);

  /* ------------------------------ live edge sync ---------------------------- */

  useEffect(() => {
    const t = window.setInterval(() => {
      const v = videoRef.current;
      if (!v) return;
      const b = v.buffered;
      if (!b.length) return;
      const end = b.end(b.length - 1);
      const lag = end - v.currentTime;
      if (lag > 2.2) {
        try {
          v.currentTime = Math.max(0, end - 0.2);
        } catch {
          /* ignore */
        }
      } else if (lag > 0.6 && !v.paused) {
        if (v.playbackRate !== 1.06) v.playbackRate = 1.06;
      } else if (v.playbackRate !== 1) {
        v.playbackRate = 1;
      }
    }, 500);
    return () => window.clearInterval(t);
  }, []);

  /* ------------------------------- video events ---------------------------- */

  const onPlaying = useCallback(() => {
    setPhase((p) => (p === 'ended' || p === 'error' ? p : 'ready'));
  }, []);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    setHasPip(Boolean(document.pictureInPictureEnabled && v.requestPictureInPicture));
    const fsHandler = () => setIsFs(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', fsHandler);
    return () => document.removeEventListener('fullscreenchange', fsHandler);
  }, []);

  /* --------------------------------- controls ------------------------------ */

  function unmute() {
    setMuted(false);
    const v = videoRef.current;
    if (v) {
      v.muted = false;
      const p = v.play();
      if (p) p.catch(() => {});
    }
  }

  function toggleMute() {
    if (muted) {
      if (volume === 0) setVolume(0.8);
      setMuted(false);
    } else {
      setMuted(true);
    }
  }

  function changeVolume(val: number) {
    const clamped = Math.max(0, Math.min(1, val));
    setVolume(clamped);
    if (clamped === 0) setMuted(true);
    else if (muted) setMuted(false);
  }

  function changeQuality(next: QualityChoice) {
    setQuality(next);
    qualityRef.current = next;
    const r = next === 'auto' ? pickAutoRendition(renditions) : next;
    wsSendRef.current({ t: 'quality', r });
  }

  async function toggleFullscreen() {
    const el = shellRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await el.requestFullscreen();
    } catch {
      /* ignore */
    }
  }

  async function togglePip() {
    const v = videoRef.current;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch {
      /* ignore */
    }
  }

  function jumpToLive() {
    const v = videoRef.current;
    if (!v) return;
    const b = v.buffered;
    if (b.length) {
      try {
        v.currentTime = Math.max(0, b.end(b.length - 1) - 0.15);
      } catch {
        /* ignore */
      }
    }
    const p = v.play();
    if (p) p.catch(() => {});
  }

  /* ---------------------------------- render ------------------------------- */

  const isLiveState = serverState === 'live';
  const showEnded = phase === 'ended' || serverState === 'ended';
  const showPaused = !showEnded && serverState === 'paused' && phase !== 'error';
  const showSpinner = !showEnded && !showPaused && phase === 'connecting';
  const showError = phase === 'error';
  const needsUnmute = phase === 'ready' && isLiveState && muted;
  const canPickQuality = renditions.length > 1;

  return (
    <div className="player-shell" ref={shellRef}>
      <video ref={videoRef} className="player-video" playsInline onClick={toggleMute} onPlaying={onPlaying} />
      <div className="player-top">
        <span className={`live-chip ${isLiveState ? '' : 'off'}`}>
          <span className="dot" />
          {showEnded ? 'Ended' : isLiveState ? 'Live' : 'Paused'}
        </span>
        {activeQ && (
          <span className="live-chip" style={{ letterSpacing: '.04em' }}>
            {activeQ === 'high' ? 'HD' : 'SD'}
          </span>
        )}
      </div>

      {showSpinner && (
        <div className="player-backdrop">
          <div className="spinner" />
          <div className="big">{serverState === 'scheduled' ? 'Not started yet' : 'Connecting to the live broadcast…'}</div>
          {message && <div className="small">{message}</div>}
        </div>
      )}

      {showPaused && (
        <div className="player-backdrop">
          <Icon name="clock" size={30} />
          <div className="big">The broadcast is paused</div>
          <div className="small">The host has paused the stream. Playback resumes automatically the moment they continue.</div>
        </div>
      )}

      {showEnded && (
        <div className="player-backdrop">
          <Icon name="broadcast" size={30} />
          <div className="big">This broadcast has ended</div>
          <div className="small">Thank you for watching. This event is now closed.</div>
        </div>
      )}

      {showError && (
        <div className="player-backdrop">
          <Icon name="lock" size={28} />
          <div className="big">Playback problem</div>
          <div className="small">{message || 'The stream could not be played.'}</div>
          <button className="btn btn-secondary" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      )}

      {needsUnmute && (
        <button className="unmute-fab" onClick={unmute}>
          <Icon name="volume" size={17} />
          Tap for sound
        </button>
      )}

      <div className="player-bar">
        <button className="pbtn" onClick={toggleMute} aria-label={muted ? 'Unmute' : 'Mute'} title={muted ? 'Unmute' : 'Mute'}>
          <Icon name="volume" size={17} />
          <span>{muted || volume === 0 ? 'Muted' : 'Sound'}</span>
        </button>
        <div className="vol-wrap">
          <input
            type="range"
            min={0}
            max={1}
            step={0.02}
            value={muted ? 0 : volume}
            aria-label="Volume"
            onChange={(e) => changeVolume(Number(e.target.value))}
          />
        </div>
        <div className="spacer" />
        {canPickQuality && (
          <select className="quality-select" value={quality} aria-label="Video quality" onChange={(e) => changeQuality(e.target.value as QualityChoice)}>
            <option value="auto">Auto quality</option>
            {renditions.includes('high') && <option value="high">HD</option>}
            {renditions.includes('low') && <option value="low">Data saver (SD)</option>}
          </select>
        )}
        <button className="pbtn" onClick={jumpToLive} aria-label="Jump to live" title="Jump to the live edge">
          <Icon name="broadcast" size={16} />
          <span>Live</span>
        </button>
        {hasPip && (
          <button className="pbtn" onClick={togglePip} aria-label="Picture in picture" title="Picture in Picture">
            <Icon name="pip" size={17} />
          </button>
        )}
        <button className="pbtn" onClick={toggleFullscreen} aria-label={isFs ? 'Exit fullscreen' : 'Fullscreen'} title={isFs ? 'Exit fullscreen' : 'Fullscreen'}>
          <Icon name="fullscreen" size={17} />
        </button>
      </div>
    </div>
  );
}
