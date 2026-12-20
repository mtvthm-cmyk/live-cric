import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, formatDateTime } from '../lib/api';
import { useToast } from '../lib/toast';
import { Icon } from '../lib/icons';

type Settings = {
  platformName: string;
  tagline: string;
  publicAccessEnabled: boolean;
  allowPrepay: boolean;
  defaultPrice: number;
  currency: string;
};

type SessionRow = { id: string; current: boolean; mfa: boolean; createdAt?: string; lastSeenAt?: string; ip?: string | null; userAgent?: string };

type Props = {
  owner: { email: string; totpEnabled: boolean; createdAt?: string } | null;
  paymentsConfigured: boolean;
  webhookConfigured: boolean;
  csrf: string | null;
  onAuthLost: () => Promise<void>;
  onOwnerChange: () => Promise<void>;
};

export function SettingsView({ owner, paymentsConfigured, webhookConfigured, onAuthLost, onOwnerChange }: Props) {
  const toast = useToast();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [name, setName] = useState('');
  const [tagline, setTagline] = useState('');
  const [defaultPrice, setDefaultPrice] = useState('');
  const [saving, setSaving] = useState(false);

  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const [resetPw, setResetPw] = useState('');
  const [busy, setBusy] = useState(false);

  const guard = useCallback((ex: unknown) => {
    if (ex instanceof ApiError && (ex.status === 401 || ex.code === 'MFA_REQUIRED' || ex.code === 'UNAUTHORIZED')) {
      void onAuthLost();
      return true;
    }
    return false;
  }, [onAuthLost]);

  const loadSettings = useCallback(async () => {
    try {
      const res = await api<{ settings: Settings }>('/api/admin/settings');
      setSettings(res.settings);
      setName(res.settings.platformName);
      setTagline(res.settings.tagline);
      setDefaultPrice(String(Math.round(res.settings.defaultPrice / 100)));
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Unable to load settings.');
    }
  }, [guard, toast]);

  const loadSessions = useCallback(async () => {
    try {
      const res = await api<{ sessions: SessionRow[] }>('/api/auth/sessions');
      setSessions(res.sessions || []);
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Unable to load sessions.');
    }
  }, [guard, toast]);

  useEffect(() => { void loadSettings(); void loadSessions(); }, [loadSettings, loadSessions]);

  async function saveSettings(patch: Partial<Settings> & { defaultPrice?: number }) {
    setSaving(true);
    try {
      const res = await api<{ settings: Settings }>('/api/admin/settings', { method: 'PUT', body: patch });
      setSettings(res.settings);
      toast.ok('Settings saved.');
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Could not save settings.');
    } finally {
      setSaving(false);
    }
  }

  async function submitGeneral(e: React.FormEvent) {
    e.preventDefault();
    const rupees = Number(defaultPrice);
    if (!Number.isFinite(rupees) || rupees < 1) return toast.error('Default price must be at least ₹1.');
    await saveSettings({ platformName: name.trim(), tagline: tagline.trim(), defaultPrice: Math.round(rupees * 100) });
  }

  async function changePassword(e: React.FormEvent) {
    e.preventDefault();
    if (pw.next !== pw.confirm) return toast.error('New password and confirmation do not match.');
    setBusy(true);
    try {
      await api('/api/auth/password', { method: 'POST', body: { current: pw.current, next: pw.next } });
      setPw({ current: '', next: '', confirm: '' });
      toast.ok('Password changed. Other sessions were signed out.');
      void loadSessions();
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Could not change password.');
    } finally {
      setBusy(false);
    }
  }

  async function resetTwoFactor(e: React.FormEvent) {
    e.preventDefault();
    if (!window.confirm('Reset two-factor authentication? You will be asked to enrol a new authenticator app right away.')) return;
    setBusy(true);
    try {
      await api('/api/auth/2fa/reset', { method: 'POST', body: { password: resetPw } });
      setResetPw('');
      toast.ok('Two-factor authentication reset.');
      await onOwnerChange();
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Could not reset 2FA.');
    } finally {
      setBusy(false);
    }
  }

  async function revokeSession(id: string) {
    try {
      await api('/api/auth/sessions/revoke', { method: 'POST', body: { id } });
      toast.ok(id === 'all' ? 'Other sessions signed out.' : 'Session revoked.');
      if (id !== 'all') void loadSessions();
      else await onOwnerChange();
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Could not revoke session.');
    }
  }

  if (!settings) {
    return <div className="card"><div className="centered-page"><div className="spinner" /></div></div>;
  }

  return (
    <div className="stack">
      <div className="grid-2">
        <form className="card" onSubmit={submitGeneral}>
          <div className="card-title">Platform identity</div>
          <div className="card-sub" style={{ marginBottom: 14 }}>Shown on the public event page and checkout.</div>
          <div className="field">
            <label>Platform name</label>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} required />
          </div>
          <div className="field">
            <label>Tagline</label>
            <input className="input" value={tagline} onChange={(e) => setTagline(e.target.value)} maxLength={140} />
          </div>
          <div className="field">
            <label>Default ticket price (₹)</label>
            <input className="input" inputMode="decimal" value={defaultPrice} onChange={(e) => setDefaultPrice(e.target.value)} />
            <div className="hint">Used to pre-fill the price when creating a new event. Each event keeps its own price.</div>
          </div>
          <button className="btn btn-primary" disabled={saving} type="submit"><Icon name="check" size={15} /> {saving ? 'Saving…' : 'Save changes'}</button>
        </form>

        <div className="stack">
          <div className="card">
            <div className="card-title">Public access</div>
            <div className="card-sub" style={{ marginBottom: 10 }}>Kill switch for every public event page and stream.</div>
            <div className="switch-row">
              <div>
                <strong>Public event access</strong>
                <div className="hint">{settings.publicAccessEnabled ? 'Enabled — viewers can open event pages and pay.' : 'Disabled — all viewers are disconnected and event pages are closed.'}</div>
              </div>
              <button
                className={`toggle ${settings.publicAccessEnabled ? 'on' : ''}`}
                onClick={() => saveSettings({ publicAccessEnabled: !settings.publicAccessEnabled })}
                disabled={saving}
                aria-pressed={settings.publicAccessEnabled}
                type="button"
              />
            </div>
            <div className="switch-row">
              <div>
                <strong>Allow paying before broadcast starts</strong>
                <div className="hint">{settings.allowPrepay ? 'Viewers can buy tickets for scheduled events in advance.' : 'Checkout opens only when an event is live.'}</div>
              </div>
              <button
                className={`toggle ${settings.allowPrepay ? 'on' : ''}`}
                onClick={() => saveSettings({ allowPrepay: !settings.allowPrepay })}
                disabled={saving}
                aria-pressed={settings.allowPrepay}
                type="button"
              />
            </div>
          </div>

          <div className="card">
            <div className="card-title">Payments (Razorpay · India)</div>
            <div className="card-sub" style={{ marginBottom: 10 }}>UPI, cards and net banking through Razorpay Checkout.</div>
            <div className="pay-status">
              <span className={`badge ${paymentsConfigured ? 'badge-green' : 'badge-muted'}`}>{paymentsConfigured ? 'API keys configured' : 'API keys not set'}</span>
              <span className={`badge ${webhookConfigured ? 'badge-green' : 'badge-muted'}`}>{webhookConfigured ? 'Webhook secret configured' : 'Webhook secret not set'}</span>
            </div>
            <div className="hint" style={{ marginTop: 10 }}>
              Set these in AppJet <strong>Settings → Environment variables</strong>: <span className="mono">RAZORPAY_KEY_ID</span>, <span className="mono">RAZORPAY_KEY_SECRET</span>, <span className="mono">RAZORPAY_WEBHOOK_SECRET</span>.
              Point the Razorpay webhook to <span className="mono">{window.location.origin}/api/payments/webhook</span> with events <span className="mono">payment.captured</span>, <span className="mono">payment.failed</span>, <span className="mono">payment_link.paid</span>.
              Every payment is verified server-side with a signature check before access is granted.
            </div>
          </div>
        </div>
      </div>

      <div className="grid-2">
        <form className="card" onSubmit={changePassword}>
          <div className="card-title">Change owner password</div>
          <div className="card-sub" style={{ marginBottom: 14 }}>Signed in as <span className="mono">{owner?.email}</span>.</div>
          <div className="field"><label>Current password</label><input className="input" type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} required /></div>
          <div className="form-grid">
            <div className="field"><label>New password</label><input className="input" type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} required /></div>
            <div className="field"><label>Confirm new password</label><input className="input" type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} required /></div>
          </div>
          <div className="hint" style={{ marginBottom: 12 }}>At least 10 characters. Use a password manager and a unique passphrase.</div>
          <button className="btn btn-primary" disabled={busy} type="submit">{busy ? 'Updating…' : 'Update password'}</button>
        </form>

        <div className="card">
          <div className="card-title">Two-factor authentication</div>
          <div className="card-sub" style={{ marginBottom: 14 }}>
            {owner?.totpEnabled ? 'TOTP is active on this account.' : 'TOTP enrolment is required — the admin stays locked until it is completed.'}
          </div>
          {owner?.totpEnabled ? (
            <form onSubmit={resetTwoFactor}>
              <div className="field">
                <label>Reset authenticator (requires password)</label>
                <input className="input" type="password" autoComplete="current-password" value={resetPw} onChange={(e) => setResetPw(e.target.value)} placeholder="Owner password" required />
                <div className="hint">Use this only if you lost your authenticator app. You will re-enrol immediately.</div>
              </div>
              <button className="btn btn-danger" disabled={busy} type="submit"><Icon name="shield" size={15} /> Reset 2FA</button>
            </form>
          ) : (
            <div className="alert alert-amber">Enrolment required. Run the 2FA prompt or reset to begin enrolment.</div>
          )}
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <div>
            <div className="card-title">Active sessions</div>
            <div className="card-sub">Devices currently signed in to the owner panel</div>
          </div>
          <button className="btn btn-ghost btn-sm" onClick={() => revokeSession('all')} type="button">Sign out all other devices</button>
        </div>
        <div className="table-wrap">
          <table className="tbl">
            <thead><tr><th>Session</th><th>2FA</th><th>IP</th><th>Created</th><th>Last activity</th><th></th></tr></thead>
            <tbody>
              {sessions.map((s) => (
                <tr key={s.id}>
                  <td><span className="mono">{s.id}</span>{s.current ? <span className="badge badge-green" style={{ marginLeft: 8 }}>This device</span> : null}</td>
                  <td>{s.mfa ? <span className="badge badge-green">Verified</span> : <span className="badge badge-paused">Pending</span>}</td>
                  <td className="mono muted">{s.ip || '—'}</td>
                  <td className="nowrap">{s.createdAt ? formatDateTime(s.createdAt) : '—'}</td>
                  <td className="nowrap">{s.lastSeenAt ? formatDateTime(s.lastSeenAt) : '—'}</td>
                  <td>{!s.current ? <button className="btn btn-ghost btn-sm" onClick={() => revokeSession(s.id)} type="button">Revoke</button> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
