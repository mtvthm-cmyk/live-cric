import { useCallback, useEffect, useState } from 'react';
import { api, setCsrf } from '../lib/api';
import { ToastProvider, useToast } from '../lib/toast';
import { Icon } from '../lib/icons';
import { Overview } from './Overview';
import { EventsView } from './EventsView';
import { Studio } from './Studio';
import { TransactionsView } from './TransactionsView';
import { SettingsView } from './SettingsView';
import { AuditView } from './AuditView';

type OwnerInfo = { email: string; totpEnabled: boolean };
type Status = {
  setupRequired: boolean;
  authenticated: boolean;
  mfaVerified: boolean;
  needMfaEnroll: boolean;
  csrf: string | null;
  owner: OwnerInfo | null;
};

const TABS: { id: string; label: string; icon: string; title: string; sub: string }[] = [
  { id: 'overview', label: 'Overview', icon: 'dashboard', title: 'Overview', sub: 'Live audience, revenue and platform health' },
  { id: 'events', label: 'Events', icon: 'calendar', title: 'Events', sub: 'Create and control every broadcast, its links, price and access' },
  { id: 'studio', label: 'Broadcast Studio', icon: 'broadcast', title: 'Broadcast Studio', sub: 'Screen capture, media playback and go-live controls' },
  { id: 'transactions', label: 'Payments', icon: 'card', title: 'Payments', sub: 'Transactions, revenue and payment statuses' },
  { id: 'settings', label: 'Settings', icon: 'settings', title: 'Settings', sub: 'Platform, payment and security controls' },
  { id: 'audit', label: 'Security Log', icon: 'shield', title: 'Security Log', sub: 'Recent owner and system activity' },
];

function Spinner({ label }: { label?: string }) {
  return (
    <div className="centered-page">
      <div className="spinner" />
      {label ? <div className="hint">{label}</div> : null}
    </div>
  );
}

/* ------------------------------- auth screens ----------------------------- */

function AuthFrame({ title, sub, children }: { title: string; sub: string; children: React.ReactNode }) {
  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand">
          <div className="brand-mark"><Icon name="shield" size={20} /></div>
          <div className="brand-name">PRIVATE LIVE</div>
        </div>
        <h1 className="auth-title">{title}</h1>
        <p className="hint">{sub}</p>
        {children}
      </div>
    </div>
  );
}

function SetupScreen({ onDone }: { onDone: () => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    if (password.length < 10) return setErr('Password must be at least 10 characters.');
    if (password !== confirm) return setErr('Passwords do not match.');
    setBusy(true);
    try {
      const res = await api<{ ok: boolean; csrf?: string }>('/api/auth/setup', { method: 'POST', body: { email, password } });
      if (res.csrf) setCsrf(res.csrf);
      await onDone();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Setup failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthFrame title="Owner setup" sub="This platform has a single owner. Create your private owner account now — registration closes immediately after this step.">
      <form className="auth-form" onSubmit={submit}>
        <div className="field">
          <label className="label" htmlFor="su-email">Owner email</label>
          <input id="su-email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required placeholder="owner@example.com" />
        </div>
        <div className="field">
          <label className="label" htmlFor="su-pass">Password</label>
          <input id="su-pass" className="input" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={10} placeholder="At least 10 characters" />
          <div className="hint">Use a long password with letters, numbers and symbols. Two-factor authentication is enabled next.</div>
        </div>
        <div className="field">
          <label className="label" htmlFor="su-conf">Confirm password</label>
          <input id="su-conf" className="input" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
        </div>
        {err ? <div className="alert alert-red">{err}</div> : null}
        <button className="btn btn-primary btn-block btn-lg" disabled={busy} type="submit">
          {busy ? 'Creating owner account…' : 'Create owner account'}
        </button>
      </form>
    </AuthFrame>
  );
}

function LoginScreen({ onDone }: { onDone: () => Promise<void> }) {
  const [stage, setStage] = useState<'creds' | 'totp'>('creds');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [challenge, setChallenge] = useState('');
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  async function submitCreds(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      const res = await api<{ stage: string; challenge?: string; csrf?: string }>('/api/auth/login', { method: 'POST', body: { email, password } });
      if (res.stage === '2fa' && res.challenge) {
        setChallenge(res.challenge);
        setStage('totp');
      } else {
        if (res.csrf) setCsrf(res.csrf);
        await onDone();
      }
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Sign in failed.');
    } finally {
      setBusy(false);
    }
  }

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      const res = await api<{ stage: string; csrf?: string }>('/api/auth/2fa/verify', { method: 'POST', body: { challenge, code } });
      if (res.csrf) setCsrf(res.csrf);
      await onDone();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Verification failed.');
    } finally {
      setBusy(false);
    }
  }

  if (stage === 'totp') {
    return (
      <AuthFrame title="Two-factor verification" sub="Enter the 6-digit code from your authenticator app, or one of your recovery codes.">
        <form className="auth-form" onSubmit={submitCode}>
          <div className="field">
            <label className="label" htmlFor="lf-code">Authentication code</label>
            <input id="lf-code" className="input code-input" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value.trim())} required autoFocus placeholder="000000" />
          </div>
          {err ? <div className="alert alert-red">{err}</div> : null}
          <button className="btn btn-primary btn-block btn-lg" disabled={busy || code.length < 6} type="submit">
            {busy ? 'Verifying…' : 'Verify and sign in'}
          </button>
          <button className="btn btn-ghost btn-block" type="button" onClick={() => { setStage('creds'); setCode(''); setErr(''); }}>
            Back
          </button>
        </form>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame title="Owner sign in" sub="Private access only. Every session requires your password and a second factor.">
      <form className="auth-form" onSubmit={submitCreds}>
        <div className="field">
          <label className="label" htmlFor="lf-email">Email</label>
          <input id="lf-email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
        </div>
        <div className="field">
          <label className="label" htmlFor="lf-pass">Password</label>
          <input id="lf-pass" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </div>
        {err ? <div className="alert alert-red">{err}</div> : null}
        <button className="btn btn-primary btn-block btn-lg" disabled={busy} type="submit">
          {busy ? 'Signing in…' : 'Continue'}
        </button>
        <div className="auth-foot">Owner access only — viewer accounts cannot enter this panel.</div>
      </form>
    </AuthFrame>
  );
}

function EnrollScreen({ onDone }: { onDone: () => Promise<void> }) {
  const [setup, setSetup] = useState<{ secret: string; qr: string; otpauth: string } | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const begin = useCallback(async () => {
    setErr('');
    try {
      const res = await api<{ secret: string; qr: string; otpauth: string }>('/api/auth/2fa/setup', { method: 'POST' });
      setSetup(res);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Unable to start 2FA setup.');
    }
  }, []);

  useEffect(() => { void begin(); }, [begin]);

  async function activate(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      const res = await api<{ ok: boolean; recoveryCodes: string[]; csrf?: string }>('/api/auth/2fa/activate', { method: 'POST', body: { code } });
      if (res.csrf) setCsrf(res.csrf);
      setCodes(res.recoveryCodes || []);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Activation failed.');
    } finally {
      setBusy(false);
    }
  }

  if (codes) {
    return (
      <AuthFrame title="Save your recovery codes" sub="These single-use codes are the only way to sign in if you lose your authenticator. Store them offline and privately.">
        <div className="codes-grid">
          {codes.map((c) => <div key={c} className="code-chip mono">{c}</div>)}
        </div>
        <div className="alert alert-amber">They are shown once and never again.</div>
        <button className="btn btn-primary btn-block btn-lg" type="button" onClick={() => void onDone()}>I have saved these codes</button>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame title="Enable two-factor authentication" sub="Scan the QR with any authenticator app (Google Authenticator, Authy, 1Password, Microsoft Authenticator), then confirm the 6-digit code.">
      {setup ? (
        <>
          <div className="qr-box"><img src={setup.qr} alt="2FA QR code" width={190} height={190} /></div>
          <div className="field">
            <label className="label">Manual setup key</label>
            <div className="secret-box mono">{setup.secret}</div>
          </div>
          <form className="auth-form" onSubmit={activate}>
            <div className="field">
              <label className="label" htmlFor="en-code">6-digit code</label>
              <input id="en-code" className="input code-input" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value.trim())} required placeholder="000000" />
            </div>
            {err ? <div className="alert alert-red">{err}</div> : null}
            <button className="btn btn-primary btn-block btn-lg" disabled={busy || code.length < 6} type="submit">
              {busy ? 'Activating…' : 'Activate 2FA'}
            </button>
          </form>
        </>
      ) : (
        <div className="stack">
          {err ? <div className="alert alert-red">{err}</div> : <div className="hint">Preparing your authenticator secret…</div>}
        </div>
      )}
    </AuthFrame>
  );
}

/* --------------------------------- shell ---------------------------------- */

function Shell({ status, onAuthLost }: { status: Status; onAuthLost: () => Promise<void> }) {
  const [tab, setTab] = useState('overview');
  const [studioEventId, setStudioEventId] = useState<string | null>(null);
  const [focusEventId, setFocusEventId] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [flags, setFlags] = useState({ paymentsConfigured: false, webhookConfigured: false });
  const toast = useToast();

  const loadFlags = useCallback(async () => {
    try {
      const res = await api<{ payment?: { configured?: boolean; webhookConfigured?: boolean } }>('/api/admin/settings');
      setFlags({
        paymentsConfigured: Boolean(res.payment?.configured),
        webhookConfigured: Boolean(res.payment?.webhookConfigured),
      });
    } catch {
      /* flags stay at their last known value */
    }
  }, []);

  useEffect(() => {
    void loadFlags();
  }, [loadFlags]);

  const reload = useCallback(async () => {
    await onAuthLost();
    await loadFlags();
  }, [onAuthLost, loadFlags]);

  const meta = TABS.find((t) => t.id === tab) || TABS[0];
  const ownerEmail = status.owner?.email || 'owner';

  async function logout() {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch {
      /* ignore */
    }
    setCsrf(null);
    await onAuthLost();
  }

  async function emergency() {
    if (!window.confirm('Emergency shutdown: immediately end every live and paused broadcast and disconnect all viewers. Continue?')) return;
    try {
      await api('/api/admin/shutdown', { method: 'POST', body: { scope: 'all' } });
      toast.ok('Emergency shutdown complete — all broadcasts stopped.');
    } catch (ex) {
      toast.error(ex instanceof Error ? ex.message : 'Shutdown failed.');
    }
  }

  function openStudio(id: string) {
    setStudioEventId(id);
    setTab('studio');
  }

  function manageEvent(id: string | null) {
    setFocusEventId(id);
    setTab('events');
  }

  return (
    <div className="shell">
      <aside className={`sidebar${navOpen ? ' open' : ''}`}>
        <div className="brand">
          <div className="brand-mark"><Icon name="shield" size={20} /></div>
          <div>
            <div className="brand-name">PRIVATE LIVE</div>
            <div className="brand-sub">Owner control panel</div>
          </div>
        </div>
        <nav className="nav">
          {TABS.map((t) => (
            <button key={t.id} className={`nav-item${tab === t.id ? ' active' : ''}`} onClick={() => { setTab(t.id); setNavOpen(false); }} type="button">
              <Icon name={t.icon} size={18} />
              <span>{t.label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="owner-line">
            <span className="badge badge-green"><Icon name="shield" size={12} /> 2FA active</span>
          </div>
          <div className="owner-email">{ownerEmail}</div>
          <button className="btn btn-ghost btn-block" onClick={() => void logout()} type="button">
            <Icon name="logout" size={16} /> Sign out
          </button>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="topbar-left">
            <button className="btn btn-icon nav-toggle" onClick={() => setNavOpen((v) => !v)} type="button" aria-label="Toggle navigation">
              <span>=</span>
            </button>
            <div>
              <h1 className="page-title">{meta.title}</h1>
              <div className="page-sub">{meta.sub}</div>
            </div>
          </div>
          <div className="topbar-right">
            <button className="btn btn-danger" onClick={() => void emergency()} type="button" title="End every broadcast and eject all viewers">
              <Icon name="power" size={16} /> Emergency shutdown
            </button>
          </div>
        </header>

        <div className="content">
          {tab === 'overview' ? <Overview onOpenStudio={openStudio} onSelectEvent={manageEvent} onAuthLost={onAuthLost} /> : null}
          {tab === 'events' ? (
            <EventsView
              selectedId={focusEventId}
              onSelectEvent={setFocusEventId}
              onOpenStudio={openStudio}
              onAuthLost={onAuthLost}
              paymentsConfigured={flags.paymentsConfigured}
            />
          ) : null}
          {tab === 'studio' ? (
            <Studio
              eventId={studioEventId}
              onSelectEvent={setStudioEventId}
              onBack={() => setTab('events')}
              onAuthLost={onAuthLost}
            />
          ) : null}
          {tab === 'transactions' ? <TransactionsView onAuthLost={onAuthLost} /> : null}
          {tab === 'settings' ? (
            <SettingsView
              owner={status.owner}
              paymentsConfigured={flags.paymentsConfigured}
              webhookConfigured={flags.webhookConfigured}
              csrf={status.csrf}
              onAuthLost={onAuthLost}
              onOwnerChange={reload}
            />
          ) : null}
          {tab === 'audit' ? <AuditView onAuthLost={onAuthLost} /> : null}
        </div>
      </div>
    </div>
  );
}

export function AdminApp() {
  const [status, setStatus] = useState<Status | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await api<Status>('/api/auth/status');
      if (s.csrf) setCsrf(s.csrf);
      setStatus(s);
    } catch (ex) {
      setFatal(ex instanceof Error ? ex.message : 'Unable to reach the server.');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  let body: React.ReactNode;
  if (fatal) {
    body = (
      <div className="centered-page">
        <div className="alert alert-red">{fatal}</div>
        <button className="btn btn-primary" onClick={() => { setFatal(null); void load(); }} type="button">Retry</button>
      </div>
    );
  } else if (!status) {
    body = <Spinner label="Checking secure session…" />;
  } else if (status.setupRequired) {
    body = <SetupScreen onDone={load} />;
  } else if (status.authenticated && status.needMfaEnroll) {
    body = <EnrollScreen onDone={load} />;
  } else if (!status.authenticated || !status.mfaVerified) {
    body = <LoginScreen onDone={load} />;
  } else {
    body = <Shell status={status} onAuthLost={load} />;
  }

  return <ToastProvider>{body}</ToastProvider>;
}
