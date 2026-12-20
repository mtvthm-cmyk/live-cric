import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, PublicEvent, formatMoney, formatDateTime, statusLabel } from '../lib/api';
import { Icon } from '../lib/icons';
import { LivePlayer } from './Player';

type PublicConfig = {
  platformName: string;
  tagline: string;
  publicAccessEnabled: boolean;
  paymentsConfigured: boolean;
};

type GrantBanner = { kind: 'ok' | 'err'; text: string } | null;

function activeSlug(): string | null {
  const path = window.location.pathname;
  const m = /^\/e\/([^/]+)\/?$/.exec(path);
  if (m) {
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  }
  return null;
}

function loadRazorpay(): Promise<boolean> {
  return new Promise((resolve) => {
    const w = window as any;
    if (w.Razorpay) {
      resolve(true);
      return;
    }
    const existing = document.querySelector('script[data-razorpay]') as HTMLScriptElement | null;
    if (existing) {
      existing.addEventListener('load', () => resolve(Boolean((window as any).Razorpay)));
      existing.addEventListener('error', () => resolve(false));
      return;
    }
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.async = true;
    s.dataset.razorpay = '1';
    s.onload = () => resolve(Boolean((window as any).Razorpay));
    s.onerror = () => resolve(false);
    document.head.appendChild(s);
  });
}

function readGrantBanner(): GrantBanner {
  const sp = new URLSearchParams(window.location.search);
  const granted = sp.get('granted');
  const grant = sp.get('grant');
  const paid = sp.get('paid');
  let banner: GrantBanner = null;
  if (granted) {
    banner = { kind: 'ok', text: 'Access granted. Welcome in — the broadcast is unlocked below.' };
  } else if (paid) {
    banner = { kind: 'ok', text: 'Thanks! Your ticket is confirmed. The broadcast unlocks automatically.' };
  } else if (grant) {
    const map: Record<string, string> = {
      invalid: 'This access link is not valid. Ask the host for a new one.',
      expired: 'This access link has expired. Ask the host for a new one.',
      used: 'This access link has already been used on another device.',
      revoked: 'This access link was revoked by the host.',
      disabled: 'Access links are not accepted for this event.',
      ended: 'This event has already ended.',
      unavailable: 'This event is currently not available.',
    };
    banner = { kind: 'err', text: map[grant] || 'This access link could not be used.' };
  }
  if (granted || grant || paid) {
    sp.delete('granted');
    sp.delete('grant');
    sp.delete('paid');
    const rest = sp.toString();
    window.history.replaceState({}, '', window.location.pathname + (rest ? `?${rest}` : ''));
  }
  return banner;
}

function Brand({ cfg }: { cfg: PublicConfig | null }) {
  return (
    <header className="pub-top">
      <div className="pub-brand">
        <span className="brand-mark" aria-hidden>
          <Icon name="broadcast" size={16} />
        </span>
        {cfg?.platformName || 'Live Broadcast'}
      </div>
      <span className="pub-secure">
        <Icon name="lock" size={13} /> Private broadcast
      </span>
    </header>
  );
}

export function PublicApp() {
  const [cfg, setCfg] = useState<PublicConfig | null>(null);
  const [slug, setSlug] = useState<string | null>(() => activeSlug());

  useEffect(() => {
    const onPop = () => setSlug(activeSlug());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    let alive = true;
    api<PublicConfig>('/api/public/config')
      .then((c) => {
        if (alive) setCfg(c);
      })
      .catch(() => {
        /* defaults render below */
      });
    return () => {
      alive = false;
    };
  }, []);

  if (slug) return <EventPage key={slug} slug={slug} cfg={cfg} />;
  return <Landing cfg={cfg} />;
}

function Landing({ cfg }: { cfg: PublicConfig | null }) {
  return (
    <div className="pub-bg">
      <Brand cfg={cfg} />
      <main className="pub-shell">
        <div className="standby-card" style={{ marginTop: 48 }}>
          <div className="brand-mark big" aria-hidden>
            <Icon name="broadcast" size={26} />
          </div>
          <h1 className="title-md">{cfg?.platformName || 'Private live broadcasts'}</h1>
          <p className="muted">
            {cfg?.tagline || 'Invitation-only paid live events, streamed privately to ticket holders.'}
          </p>
          <p className="muted">
            There is nothing to browse here. Open the private event link you were given to pay for your ticket and watch the broadcast.
          </p>
          {cfg && !cfg.publicAccessEnabled && (
            <p className="muted">
              <Icon name="lock" size={13} /> Public event access is currently switched off by the host.
            </p>
          )}
        </div>
      </main>
      <footer className="pub-foot">Secure payments · One-way private broadcast</footer>
    </div>
  );
}

type PayError = string | null;

function EventPage({ slug, cfg }: { slug: string; cfg: PublicConfig | null }) {
  const [event, setEvent] = useState<PublicEvent | null>(null);
  const [loadError, setLoadError] = useState<{ code: string; text: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [count, setCount] = useState(0);
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState<PayError>(null);
  const [banner, setBanner] = useState<GrantBanner>(() => readGrantBanner());
  const [dismissedGrant, setDismissedGrant] = useState(false);
  const aliveRef = useRef(true);

  const loadEvent = useCallback(async () => {
    try {
      const data = await api<{ event: PublicEvent }>(`/api/public/events/${encodeURIComponent(slug)}`);
      if (!aliveRef.current) return;
      setEvent(data.event);
      setCount((prev) => (typeof data.event.viewerCount === 'number' ? data.event.viewerCount : prev));
      setLoadError(null);
    } catch (e) {
      if (!aliveRef.current) return;
      if (e instanceof ApiError) {
        const map: Record<string, string> = {
          NOT_FOUND: 'This event does not exist or the link is incorrect.',
          EVENT_DISABLED: 'This event has been disabled by the host.',
          EVENT_ARCHIVED: 'This event is no longer available.',
          PUBLIC_ACCESS_DISABLED: 'Public event access is currently switched off by the host.',
          ACCESS_REVOKED: 'Your access to this event has been revoked.',
        };
        setLoadError({ code: e.code, text: map[e.code] || e.message || 'This event is not available.' });
      } else {
        setLoadError({ code: 'NETWORK', text: 'Could not reach the server. Check your connection — retrying automatically.' });
      }
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [slug]);

  useEffect(() => {
    aliveRef.current = true;
    setLoading(true);
    setDismissedGrant(false);
    loadEvent();
    const t = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      loadEvent();
    }, 5000);
    const onVis = () => {
      if (document.visibilityState === 'visible') loadEvent();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      aliveRef.current = false;
      window.clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [loadEvent]);

  const startPayment = useCallback(async () => {
    if (!event || paying) return;
    setPayError(null);
    setPaying(true);
    try {
      const order = await api<any>(`/api/public/events/${encodeURIComponent(slug)}/order`, { method: 'POST' });
      const ok = await loadRazorpay();
      if (!ok) {
        setPaying(false);
        setPayError('Could not load the secure payment window. Check your connection (or any script blocker) and try again.');
        return;
      }
      const w = window as any;
      const rzp = new w.Razorpay({
        key: order.keyId,
        amount: order.amount,
        currency: order.currency,
        name: order.platformName || cfg?.platformName || event.platformName || 'Live Broadcast',
        description: order.event?.title || event.title,
        order_id: order.orderId,
        notes: { eventId: order.eventId || '', txnId: order.txnId || '' },
        theme: { color: '#e11d2e' },
        handler: async (resp: any) => {
          try {
            await api(`/api/public/events/${encodeURIComponent(slug)}/verify`, {
              method: 'POST',
              body: {
                razorpay_order_id: resp.razorpay_order_id,
                razorpay_payment_id: resp.razorpay_payment_id,
                razorpay_signature: resp.razorpay_signature,
              },
            });
            setPaying(false);
            setBanner({ kind: 'ok', text: 'Payment verified. Enjoy the broadcast!' });
            setDismissedGrant(false);
            await loadEvent();
          } catch (e) {
            setPaying(false);
            if (e instanceof ApiError && e.code === 'PAYMENT_SIGNATURE_INVALID') {
              setPayError('We could not verify this payment. If money was deducted, contact the host with your payment ID: ' + (resp?.razorpay_payment_id || '—'));
            } else {
              setPayError(e instanceof Error ? e.message : 'Payment verification failed. Please try again.');
            }
            loadEvent();
          }
        },
        modal: {
          ondismiss: () => {
            setPaying(false);
          },
        },
      });
      rzp.on('payment.failed', (resp: any) => {
        setPaying(false);
        setPayError(resp?.error?.description || 'The payment did not go through. No money should have been deducted — please try again.');
      });
      rzp.open();
    } catch (e) {
      setPaying(false);
      if (e instanceof ApiError) {
        if (e.code === 'ALREADY_ENTITLED' || e.code === 'ALREADY_HAS_ACCESS') {
          await loadEvent();
          return;
        }
        if (e.code === 'PAYMENTS_NOT_CONFIGURED') {
          setPayError('Online payments are not enabled for this event yet. Please contact the host for an access link.');
          return;
        }
        if (e.code === 'EVENT_ENDED') {
          setPayError('This event has ended. Tickets are no longer available.');
          loadEvent();
          return;
        }
        setPayError(e.message);
        return;
      }
      setPayError(e instanceof Error ? e.message : 'Could not start the payment.');
    }
  }, [event, paying, slug, cfg, loadEvent]);

  const onAccessLost = useCallback(() => {
    loadEvent();
  }, [loadEvent]);

  /* --------------------------------- render -------------------------------- */

  if (loading && !event && !loadError) {
    return (
      <div className="pub-bg">
        <Brand cfg={cfg} />
        <main className="pub-shell">
          <div className="standby-card" style={{ marginTop: 60 }}>
            <div className="spinner" />
            <p className="muted">Loading event…</p>
          </div>
        </main>
      </div>
    );
  }

  if (loadError && !event) {
    return (
      <div className="pub-bg">
        <Brand cfg={cfg} />
        <main className="pub-shell">
          <div className="standby-card" style={{ marginTop: 60 }}>
            <div className="brand-mark big" aria-hidden>
              <Icon name={loadError.code === 'NETWORK' ? 'clock' : 'lock'} size={24} />
            </div>
            <h1 className="title-md">{loadError.code === 'NETWORK' ? 'Connection problem' : 'Event unavailable'}</h1>
            <p className="muted">{loadError.text}</p>
            {loadError.code === 'NETWORK' && (
              <button className="btn btn-secondary" onClick={() => loadEvent()}>
                Try again
              </button>
            )}
          </div>
        </main>
      </div>
    );
  }

  if (loadError && event) {
    return (
      <div className="pub-bg">
        <Brand cfg={cfg} />
        <main className="pub-shell">
          <div className="standby-card" style={{ marginTop: 60 }}>
            <h1 className="title-md">Access unavailable</h1>
            <p className="muted">{loadError.text}</p>
          </div>
        </main>
        <footer className="pub-foot">Private broadcast</footer>
      </div>
    );
  }

  if (!event) return null;

  const status = event.status;
  const isPaused = status === 'paused';
  const isLive = status === 'live';
  const isEnded = status === 'ended';
  const isScheduled = status === 'scheduled';
  const canWatch = event.hasAccess && !isScheduled && !isEnded;
  const showPaywall = !event.hasAccess && !isEnded;
  const onlinePayment = Boolean(event.paymentsConfigured) && event.price >= 100;
  const payingText = formatMoney(event.price);
  const bannerVisible = banner && !dismissedGrant;

  return (
    <div className="pub-bg">
      <Brand cfg={cfg} />
      <main className={`pub-shell${canWatch ? ' wide' : ''}`}>
        {bannerVisible && banner && (
          <div className={`notice ${banner.kind === 'ok' ? 'notice-ok' : 'notice-err'} grant-banner`}>
            <span>{banner.text}</span>
            <button className="icon-btn" aria-label="Dismiss" onClick={() => setDismissedGrant(true)}>
              ×
            </button>
          </div>
        )}

        <section className="event-hero">
          <div className="hero-row">
            <span className={`badge badge-${status}`}>
              {isLive && <span className="dot" />} {statusLabel(status)}
            </span>
            <span className="eye-chip" title="Connected viewers watching right now">
              <Icon name="eye" size={15} /> {count}
            </span>
          </div>
          <h1 className="event-title">{event.title}</h1>
          {event.description && <p className="event-desc">{event.description}</p>}
          <div className="event-meta">
            <span>
              <Icon name="clock" size={14} /> {isScheduled ? `Scheduled for ${formatDateTime(event.startsAt)}` : formatDateTime(event.startsAt)}
            </span>
            <span>
              <Icon name="tag" size={14} /> {event.price > 0 ? formatMoney(event.price) : 'Free access'}
            </span>
            {isLive && <span className="meta-live">Happening now</span>}
            {isPaused && <span className="meta-paused">Host paused the stream — hold tight</span>}
            {isEnded && <span>Broadcast ended{event.endedAt ? ` · ${formatDateTime(event.endedAt)}` : ''}</span>}
          </div>
        </section>

        {canWatch && (
          <section className="watch-wrap">
            <LivePlayer slug={slug} onCount={setCount} onAccessLost={onAccessLost} />
            <div className="watch-foot">
              <span>
                <Icon name="lock" size={13} /> You have a valid ticket for this broadcast. Keep this page open — playback
                reconnects automatically if your connection drops.
              </span>
            </div>
          </section>
        )}

        {event.hasAccess && isScheduled && (
          <section className="standby-card">
            <div className="brand-mark big" aria-hidden>
              <Icon name="clock" size={24} />
            </div>
            <h2 className="title-md">You&rsquo;re in — the show starts soon</h2>
            <p className="muted">
              Scheduled for {formatDateTime(event.startsAt)}. Keep this page open: the live player appears on its own the
              moment the host goes on air.
            </p>
          </section>
        )}

        {isEnded && (
          <section className="standby-card">
            <div className="brand-mark big" aria-hidden>
              <Icon name="broadcast" size={24} />
            </div>
            <h2 className="title-md">This broadcast has ended</h2>
            <p className="muted">This event is closed and tickets are no longer available.</p>
            {event.hasAccess && <p className="muted">Thank you for watching.</p>}
          </section>
        )}

        {showPaywall && (
          <section className="pay-grid">
            <div className="pay-card">
              <div className="pay-price-row">
                <span className="pay-price">{event.price > 0 ? formatMoney(event.price) : 'Free'}</span>
                <span className="muted small">one-time ticket · {statusLabel(status)}</span>
              </div>
              <p className="muted small">
                {isScheduled
                  ? event.allowPrepay
                    ? `Buy your ticket now and it unlocks automatically when the broadcast starts at ${formatDateTime(event.startsAt)}.`
                    : `Tickets open when the host goes live at ${formatDateTime(event.startsAt)}. This page updates automatically.`
                  : isPaused
                    ? 'The host paused the broadcast. Buy your ticket now and you will be in the moment playback resumes.'
                    : 'The broadcast is live right now. Buy your ticket to unlock the video instantly after payment is verified.'}
              </p>

              {onlinePayment ? (
                <>
                  <button className="btn btn-primary btn-lg btn-block" onClick={startPayment} disabled={paying}>
                    {paying ? 'Waiting for payment…' : event.price > 0 ? `Pay ${payingText} & Watch` : 'Unlock & Watch'}
                  </button>
                  <p className="muted small pay-note">
                    <Icon name="lock" size={12} /> Secure payment via Razorpay — UPI, cards and net banking. Access is granted
                    only after payment is verified.
                  </p>
                </>
              ) : (
                <p className="notice notice-err" style={{ marginBottom: 0 }}>
                  {event.price > 0 && !event.paymentsConfigured
                    ? 'Online ticket sales are not enabled for this event yet. Contact the host to arrange access.'
                    : event.price > 0
                      ? 'This ticket price is not eligible for online checkout. Contact the host for an access link.'
                      : 'This is a private broadcast. Contact the host for your access link.'}
                </p>
              )}

              {payError && (
                <div className="notice notice-err" style={{ marginTop: 12, marginBottom: 0 }}>
                  {payError}
                </div>
              )}

              {event.supportNote && (
                <p className="muted small" style={{ marginTop: 12 }}>
                  Need help? {event.supportNote}
                </p>
              )}
            </div>

            <div className="pay-side">
              <h3 className="side-title">What you get</h3>
              <ul className="side-list">
                <li>
                  <Icon name="broadcast" size={15} /> Full live broadcast with the host&rsquo;s screen and uploaded media
                </li>
                <li>
                  <Icon name="fullscreen" size={15} /> Fullscreen, Picture-in-Picture and quality control
                </li>
                <li>
                  <Icon name="volume" size={15} /> Volume control with screen audio when shared
                </li>
                <li>
                  <Icon name="clock" size={15} /> Automatic reconnect and live-edge catch-up
                </li>
                <li>
                  <Icon name="lock" size={15} /> One ticket per viewer, strictly private and one-way
                </li>
              </ul>
              <p className="muted small">Payments are verified before any video is delivered. Unauthorized viewers never receive the stream.</p>
            </div>
          </section>
        )}
      </main>
      <footer className="pub-foot">
        {cfg?.platformName || event.platformName} · Private one-way broadcast · {isScheduled || isLive || isPaused ? 'One ticket per viewer' : 'Thank you for watching'}
      </footer>
    </div>
  );
}
