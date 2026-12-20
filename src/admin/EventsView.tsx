import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ApiError,
  AdminEvent,
  formatMoney,
  formatDateTime,
  toLocalInput,
  statusLabel,
  copyText,
  navigate,
} from '../lib/api';
import { useToast, usePoll } from '../lib/toast';
import { Icon } from '../lib/icons';

type Props = {
  selectedId: string | null;
  onSelectEvent: (id: string | null) => void;
  onOpenStudio: (id: string) => void;
  onAuthLost: () => Promise<void>;
  paymentsConfigured: boolean;
};

type Entitlement = {
  id: string;
  label: string;
  viewerId: string;
  source: string;
  createdAt: string;
  revokedAt?: string | null;
  note?: string;
  transactionId?: string | null;
  duplicate?: boolean;
};

type ConnectedViewer = {
  viewerId: string;
  label: string;
  preview?: boolean;
  quality?: string;
  connectedAt?: string;
  ready?: boolean;
};

type Txn = { id: string; amount: number; currency?: string; status: string; createdAt: string; method?: string | null; paymentId?: string | null; note?: string; eventId?: string };

type Audience = {
  stats: AdminEvent['stats'];
  connected: ConnectedViewer[];
  entitlements: Entitlement[];
  transactions: Txn[];
};

const emptyForm = (defaultPrice: number) => ({
  title: '',
  description: '',
  startsAt: toLocalInput(new Date(Date.now() + 3600 * 1000).toISOString()),
  price: String(Math.round(defaultPrice / 100)),
});

function sourceLabel(s: string) {
  if (s === 'payment') return 'Razorpay payment';
  if (s === 'manual') return 'Manual grant';
  if (s === 'grant-link') return 'Private grant link';
  if (s === 'admin') return 'Owner preview';
  return s;
}

export function EventsView({ selectedId, onSelectEvent, onOpenStudio, onAuthLost, paymentsConfigured }: Props) {
  const toast = useToast();
  const [events, setEvents] = useState<AdminEvent[] | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState(emptyForm(19900));
  const [edit, setEdit] = useState<{ id: string; title: string; description: string; startsAt: string; price: string } | null>(null);
  const [detail, setDetail] = useState<AdminEvent | null>(null);
  const [audience, setAudience] = useState<Audience | null>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [grantLink, setGrantLink] = useState<{ url: string; expiresAt?: string } | null>(null);
  const [payLink, setPayLink] = useState<{ url: string; paymentLinkId?: string } | null>(null);
  const [confirmId, setConfirmId] = useState('');
  const [note, setNote] = useState('');
  const didInit = useRef(false);

  const guard = useCallback((ex: unknown) => {
    if (ex instanceof ApiError && (ex.status === 401 || ex.code === 'MFA_REQUIRED' || ex.code === 'UNAUTHORIZED')) {
      void onAuthLost();
      return true;
    }
    return false;
  }, [onAuthLost]);

  const loadEvents = useCallback(async () => {
    try {
      const res = await api<{ events: AdminEvent[] }>(`/api/admin/events${showArchived ? '?archived=1' : ''}`);
      setEvents(res.events);
      setErr('');
    } catch (ex) {
      if (!guard(ex)) setErr(ex instanceof Error ? ex.message : 'Unable to load events.');
    }
  }, [guard, showArchived]);

  const loadDetail = useCallback(async (id: string) => {
    try {
      const [evRes, aud] = await Promise.all([
        api<{ event: AdminEvent }>(`/api/admin/events/${id}`),
        api<Audience>(`/api/admin/events/${id}/audience`),
      ]);
      setDetail(evRes.event);
      setAudience(aud);
    } catch (ex) {
      if (!guard(ex)) setErr(ex instanceof Error ? ex.message : 'Unable to load the event.');
    }
  }, [guard]);

  useEffect(() => {
    void loadEvents();
  }, [loadEvents]);

  useEffect(() => {
    let stop = false;
    (async () => {
      if (didInit.current) return;
      didInit.current = true;
      try {
        const res = await api<{ settings: { defaultPrice: number } }>('/api/admin/settings');
        if (!stop) setForm(emptyForm(res.settings.defaultPrice));
      } catch { /* keep default */ }
    })();
    return () => { stop = true; };
  }, []);

  // Once initial overview selection arrives (or user clicks), load the detail and keep it fresh
  useEffect(() => {
    if (selectedId && !detail) void loadDetail(selectedId);
  }, [selectedId, detail, loadDetail]);

  const pollDetail = useCallback(async () => {
    if (!detail) return;
    await loadDetail(detail.id);
  }, [detail, loadDetail]);
  usePoll(pollDetail, 3500);

  const selected = useMemo(() => events?.find((e) => e.id === selectedId) || null, [events, selectedId]);

  async function act(ev: AdminEvent, action: string) {
    setBusy(action);
    try {
      await api(`/api/admin/events/${ev.id}/action`, { method: 'POST', body: { action } });
      toast.ok(`Event ${action === 'unarchive' ? 'restored' : action + 'd'} successfully.`);
      setConfirmId('');
      await loadEvents();
      await loadDetail(ev.id);
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : `Could not ${action} event.`);
    } finally {
      setBusy('');
    }
  }

  async function createEvent(e: React.FormEvent) {
    e.preventDefault();
    const rupees = Number(form.price);
    if (!form.title.trim()) return toast.error('Give the event a title.');
    if (!Number.isFinite(rupees) || rupees < 1) return toast.error('Ticket price must be at least ₹1.');
    setBusy('create');
    try {
      const res = await api<{ event: AdminEvent }>('/api/admin/events', {
        method: 'POST',
        body: { title: form.title.trim(), description: form.description.trim(), startsAt: new Date(form.startsAt).toISOString(), price: Math.round(rupees * 100) },
      });
      toast.ok('Event created.');
      setCreating(false);
      setForm(emptyForm( Math.round(rupees * 100) ));
      await loadEvents();
      onSelectEvent(res.event.id);
      setDetail(res.event);
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Could not create the event.');
    } finally {
      setBusy('');
    }
  }

  async function saveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!edit) return;
    const rupees = Number(edit.price);
    if (!Number.isFinite(rupees) || rupees < 1) return toast.error('Ticket price must be at least ₹1.');
    setBusy('edit');
    try {
      await api(`/api/admin/events/${edit.id}`, {
        method: 'PUT',
        body: { title: edit.title.trim(), description: edit.description.trim(), startsAt: new Date(edit.startsAt).toISOString(), price: Math.round(rupees * 100) },
      });
      toast.ok('Event updated.');
      setEdit(null);
      await loadEvents();
      await loadDetail(edit.id);
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Could not update the event.');
    } finally {
      setBusy('');
    }
  }

  async function removeEvent(ev: AdminEvent) {
    if (!window.confirm(`Permanently delete "${ev.title}"? This cannot be undone.`)) return;
    setBusy('delete');
    try {
      await api(`/api/admin/events/${ev.id}`, { method: 'DELETE' });
      toast.ok('Event deleted.');
      setDetail(null);
      setAudience(null);
      onSelectEvent(null);
      await loadEvents();
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Could not delete the event.');
    } finally {
      setBusy('');
    }
  }

  async function createGrantLink(ev: AdminEvent) {
    setBusy('grant-link');
    try {
      const res = await api<{ url?: string; link?: { url: string; expiresAt?: string } }>(`/api/admin/events/${ev.id}/grant-link`, { method: 'POST', body: {} });
      const url = res.url || res.link?.url || '';
      setGrantLink({ url, expiresAt: res.link?.expiresAt });
      if (url) toast.ok('Private access link ready.');
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Could not create a grant link.');
    } finally {
      setBusy('');
    }
  }

  async function createPayLink(ev: AdminEvent) {
    setBusy('pay-link');
    try {
      const res = await api<{ link?: { shortUrl?: string; url?: string; paymentLinkId?: string }; url?: string }>(`/api/admin/events/${ev.id}/payment-link`, { method: 'POST', body: {} });
      const link = res.link || {};
      setPayLink({ url: res.url || link.shortUrl || link.url || '', paymentLinkId: link.paymentLinkId });
      toast.ok('Razorpay checkout link created.');
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Could not create a Razorpay checkout link.');
    } finally {
      setBusy('');
    }
  }

  async function manualGrant(ev: AdminEvent) {
    if (!note.trim()) return toast.error('Add a short note (viewer name or phone) so you know who this access belongs to.');
    setBusy('grant');
    try {
      await api(`/api/admin/events/${ev.id}/grant`, { method: 'POST', body: { note: note.trim() } });
      setNote('');
      toast.ok('Access granted. Share the event link with this viewer.');
      await loadDetail(ev.id);
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Could not grant access.');
    } finally {
      setBusy('');
    }
  }

  async function revoke(ent: Entitlement) {
    if (!window.confirm(`Revoke access for ${ent.label}?`)) return;
    setBusy(ent.id);
    try {
      await api(`/api/admin/entitlements/${ent.id}/revoke`, { method: 'POST', body: {} });
      toast.ok('Access revoked.');
      if (detail) await loadDetail(detail.id);
    } catch (ex) {
      if (!guard(ex)) toast.error(ex instanceof Error ? ex.message : 'Could not revoke access.');
    } finally {
      setBusy('');
    }
  }

  function refreshAll() {
    void loadEvents();
    if (detail) void loadDetail(detail.id);
  }

  return (
    <div className="events-layout">
      <div className="stack">
        <div className="card">
          <div className="card-head">
            <div>
              <div className="card-title">Your events</div>
              <div className="card-sub">Each event gets a random unguessable link and its own ticket price</div>
            </div>
            <button className="btn btn-primary btn-sm" onClick={() => setCreating(true)} type="button"><Icon name="plus" size={15} /> New event</button>
          </div>
          <div className="row" style={{ marginBottom: 10 }}>
            <button className={`btn btn-sm ${!showArchived ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setShowArchived(false)} type="button">Active</button>
            <button className={`btn btn-sm ${showArchived ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setShowArchived(true)} type="button">Archived</button>
          </div>
          {err ? <div className="alert alert-red">{err}</div> : null}
          {!events ? <div className="centered-page"><div className="spinner" /></div> : events.length === 0 ? (
            <div className="empty">{showArchived ? 'No archived events.' : 'No events yet. Create your first broadcast.'}</div>
          ) : (
            <div className="event-list">
              {events.map((ev) => (
                <div
                  key={ev.id}
                  className={`event-row ${selectedId === ev.id ? 'selected' : ''}`}
                  onClick={() => { onSelectEvent(ev.id); setDetail(null); setAudience(null); setGrantLink(null); setPayLink(null); }}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === 'Enter') { onSelectEvent(ev.id); setDetail(null); setAudience(null); } }}
                >
                  <div className="grow">
                    <div className="event-row-title">{ev.title}</div>
                    <div className="event-meta">
                      <span>{formatDateTime(ev.startsAt)}</span>
                      <span className="price-tag">{formatMoney(ev.price)}</span>
                    </div>
                  </div>
                  <div className="stack-tight-end">
                    <span className={`badge badge-${ev.status}`}>{ev.status === 'live' ? <span className="dot" /> : null}{statusLabel(ev.status)}</span>
                    <div className="row-wrap">
                      {!ev.enabled ? <span className="badge badge-muted">Disabled</span> : null}
                      {ev.archived ? <span className="badge badge-muted">Archived</span> : null}
                      <span className="mini-stat"><Icon name="eye" size={12} /> {ev.stats.connected}</span>
                      <span className="mini-stat"><Icon name="users" size={12} /> {ev.stats.paidViewers}</span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="stack">
        {!detail || !audience ? (
          <div className="card">
            <div className="empty">{selected ? 'Loading event…' : 'Select an event on the left to manage it, share its link, and watch its audience.'}</div>
          </div>
        ) : (
          <>
            <div className="card event-hero">
              <div className="card-head">
                <div>
                  <div className="row-wrap">
                    <span className={`badge badge-${detail.status}`}>{detail.status === 'live' ? <span className="dot" /> : null}{statusLabel(detail.status)}</span>
                    {!detail.enabled ? <span className="badge badge-muted">Disabled</span> : null}
                    {detail.archived ? <span className="badge badge-muted">Archived</span> : null}
                  </div>
                  <div className="card-title" style={{ marginTop: 8 }}>{detail.title}</div>
                  <div className="card-sub">{detail.description || 'No description yet.'}</div>
                </div>
              </div>
              <div className="event-meta" style={{ marginBottom: 12 }}>
                <span><Icon name="clock" size={14} /> {formatDateTime(detail.startsAt)}</span>
                <span className="price-tag">{formatMoney(detail.price)}</span>
                <span className="mono muted">/e/{detail.slug}</span>
              </div>

              <div className="row-wrap" style={{ marginBottom: 12 }}>
                <button className="btn btn-primary" onClick={() => onOpenStudio(detail.id)} type="button"><Icon name="broadcast" size={15} /> Broadcast Studio</button>
                <button className="btn btn-ghost" onClick={() => setEdit({ id: detail.id, title: detail.title, description: detail.description, startsAt: toLocalInput(detail.startsAt), price: String(Math.round(detail.price / 100)) })} type="button"><Icon name="edit" size={15} /> Edit details</button>
                {detail.status === 'scheduled' ? <button className="btn btn-success" onClick={() => act(detail, 'start')} disabled={busy !== ''} type="button"><Icon name="play" size={15} /> Mark live</button> : null}
                {detail.status === 'live' ? <button className="btn btn-ghost" onClick={() => act(detail, 'pause')} disabled={busy !== ''} type="button"><Icon name="pause" size={15} /> Pause</button> : null}
                {detail.status === 'paused' ? <button className="btn btn-success" onClick={() => act(detail, 'resume')} disabled={busy !== ''} type="button"><Icon name="play" size={15} /> Resume</button> : null}
                {detail.status !== 'ended' ? <button className="btn btn-danger" onClick={() => act(detail, 'end')} disabled={busy !== ''} type="button"><Icon name="stop" size={15} /> End broadcast</button> : null}
                {detail.status === 'ended' ? <button className="btn btn-ghost" onClick={() => act(detail, 'schedule')} disabled={busy !== ''} type="button"><Icon name="clock" size={15} /> Reschedule</button> : null}
              </div>
              <div className="row-wrap">
                {detail.enabled ? <button className="btn btn-ghost btn-sm" onClick={() => act(detail, 'disable')} disabled={busy !== ''} type="button"><Icon name="lock" size={14} /> Disable public access</button>
                  : <button className="btn btn-success btn-sm" onClick={() => act(detail, 'enable')} disabled={busy !== ''} type="button"><Icon name="check" size={14} /> Enable public access</button>}
                {detail.archived ? <button className="btn btn-ghost btn-sm" onClick={() => act(detail, 'unarchive')} disabled={busy !== ''} type="button">Restore from archive</button>
                  : <button className="btn btn-ghost btn-sm" onClick={() => act(detail, 'archive')} disabled={busy !== ''} type="button"><Icon name="archive" size={14} /> Archive</button>}
                <button className="btn btn-danger btn-sm" onClick={() => removeEvent(detail)} disabled={busy !== ''} type="button"><Icon name="trash" size={14} /> Delete</button>
                <button className="btn btn-danger btn-sm" onClick={() => setConfirmId(detail.id)} disabled={busy !== ''} type="button"><Icon name="shield" size={14} /> Emergency shutdown</button>
              </div>
            </div>

            <div className="card">
              <div className="card-title">Share & sell</div>
              <div className="card-sub" style={{ marginBottom: 12 }}>Send the event link (includes checkout), or copy a direct Razorpay payment link.</div>
              <div className="link-row">
                <div className="link-box"><span className="mono">{detail.links.event}</span></div>
                <button className="btn btn-ghost btn-sm" onClick={() => copyText(detail.links.event).then(() => toast.ok('Event link copied.'))} type="button"><Icon name="copy" size={14} /> Copy</button>
                <button className="btn btn-ghost btn-sm" onClick={() => navigate(`/e/${detail.slug}`)} type="button"><Icon name="eye" size={14} /> Preview page</button>
              </div>
              <div className="link-row">
                <div className="link-box"><span className="mono">{detail.links.checkout}</span></div>
                <button className="btn btn-ghost btn-sm" onClick={() => copyText(detail.links.checkout).then(() => toast.ok('Checkout link copied.'))} type="button"><Icon name="copy" size={14} /> Copy</button>
              </div>
              <div className="row-wrap" style={{ marginTop: 10 }}>
                <button className="btn btn-ghost btn-sm" onClick={() => createPayLink(detail)} disabled={busy === 'pay-link'} type="button"><Icon name="card" size={14} /> {busy === 'pay-link' ? 'Creating…' : 'Create Razorpay checkout link'}</button>
                <button className="btn btn-ghost btn-sm" onClick={() => createGrantLink(detail)} disabled={busy === 'grant-link'} type="button"><Icon name="link" size={14} /> {busy === 'grant-link' ? 'Creating…' : 'Create private access link'}</button>
              </div>
              {!paymentsConfigured ? <div className="hint" style={{ marginTop: 8 }}>Razorpay keys are not set yet — the checkout link appears here once they are configured in environment variables.</div> : null}
              {payLink?.url ? (
                <div className="link-row" style={{ marginTop: 10 }}>
                  <div className="link-box"><span className="mono">{payLink.url}</span></div>
                  <button className="btn btn-ghost btn-sm" onClick={() => copyText(payLink.url).then(() => toast.ok('Payment link copied.'))} type="button"><Icon name="copy" size={14} /> Copy</button>
                </div>
              ) : null}
              {grantLink?.url ? (
                <div className="link-row" style={{ marginTop: 10 }}>
                  <div className="link-box"><span className="mono">{grantLink.url}</span></div>
                  <button className="btn btn-ghost btn-sm" onClick={() => copyText(grantLink.url).then(() => toast.ok('Private access link copied.'))} type="button"><Icon name="copy" size={14} /> Copy</button>
                </div>
              ) : null}
              {grantLink?.url ? <div className="hint" style={{ marginTop: 6 }}>Anyone who opens this single-use link gets free access to this event (expires {grantLink.expiresAt ? formatDateTime(grantLink.expiresAt) : 'in 7 days'}).</div> : null}
              <div className="divider" />
              <div className="field">
                <label>Grant access to this browser manually</label>
                <div className="row">
                  <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Viewer name / phone (note)" />
                  <button className="btn btn-success" onClick={() => manualGrant(detail)} disabled={busy === 'grant'} type="button">Grant to me</button>
                </div>
                <div className="hint">Useful to give yourself access in this browser. Separate individual viewers use the private access link or pay.</div>
              </div>
            </div>

            <div className="stat-grid stat-grid-4">
              <div className="stat"><div className="stat-label"><Icon name="eye" size={14} /> Connected now</div><div className="stat-value">{audience.stats.connected}</div></div>
              <div className="stat"><div className="stat-label"><Icon name="users" size={14} /> Paid viewers</div><div className="stat-value">{audience.stats.paidViewers}</div></div>
              <div className="stat"><div className="stat-label"><Icon name="card" size={14} /> Successful payments</div><div className="stat-value success">{audience.stats.successfulPayments}</div></div>
              <div className="stat"><div className="stat-label"><Icon name="cash" size={14} /> Revenue</div><div className="stat-value success">{formatMoney(audience.stats.revenue)}</div></div>
            </div>

            <div className="card">
              <div className="card-head">
                <div>
                  <div className="card-title">Live audience</div>
                  <div className="card-sub">Real connections right now — refreshes automatically</div>
                </div>
                <button className="btn btn-ghost btn-sm" onClick={refreshAll} type="button"><Icon name="refresh" size={14} /> Refresh</button>
              </div>
              {audience.connected.length === 0 ? <div className="empty">No viewers connected right now.</div> : (
                <div className="table-wrap">
                  <table className="tbl">
                    <thead><tr><th>Viewer</th><th>Stream</th><th>Quality</th><th>Connected</th></tr></thead>
                    <tbody>
                      {audience.connected.map((v) => (
                        <tr key={v.viewerId + (v.preview ? 'p' : '')}>
                          <td><span className="mono">{v.label}</span>{v.preview ? <span className="badge badge-paused" style={{ marginLeft: 8 }}>Preview</span> : null}</td>
                          <td>{v.ready ? <span className="badge badge-green">Playing</span> : <span className="badge badge-muted">Connecting…</span>}</td>
                          <td>{v.quality || 'auto'}</td>
                          <td>{v.connectedAt ? formatDateTime(v.connectedAt) : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="card">
              <div className="card-head">
                <div>
                  <div className="card-title">Access list</div>
                  <div className="card-sub">Every viewer allowed into this event — revoke instantly at any time</div>
                </div>
              </div>
              {audience.entitlements.length === 0 ? <div className="empty">No access granted yet.</div> : (
                <div className="table-wrap">
                  <table className="tbl">
                    <thead><tr><th>Viewer</th><th>Source</th><th>Granted</th><th>Status</th><th></th></tr></thead>
                    <tbody>
                      {audience.entitlements.map((ent) => (
                        <tr key={ent.id}>
                          <td><span className="mono">{ent.label}</span>{ent.note ? <div className="hint">{ent.note}</div> : null}</td>
                          <td>{sourceLabel(ent.source)}{ent.transactionId ? <div className="hint mono">{ent.transactionId}</div> : null}</td>
                          <td className="nowrap">{formatDateTime(ent.createdAt)}</td>
                          <td>{ent.revokedAt ? <span className="badge badge-muted">Revoked</span> : <span className="badge badge-green">Active</span>}</td>
                          <td>{!ent.revokedAt ? <button className="btn btn-danger btn-sm" onClick={() => revoke(ent)} disabled={busy === ent.id} type="button">Revoke</button> : null}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="card">
              <div className="card-title">Event transactions</div>
              <div className="card-sub" style={{ marginBottom: 10 }}>Payments for this event only</div>
              {audience.transactions.length === 0 ? <div className="empty">No payments yet.</div> : (
                <div className="table-wrap">
                  <table className="tbl">
                    <thead><tr><th>Time</th><th>Amount</th><th>Status</th><th>Method</th><th>Payment ID</th></tr></thead>
                    <tbody>
                      {audience.transactions.map((t) => (
                        <tr key={t.id}>
                          <td className="nowrap">{formatDateTime(t.createdAt)}</td>
                          <td>{formatMoney(t.amount)}</td>
                          <td><span className={`badge ${t.status === 'paid' ? 'badge-green' : t.status === 'refunded' ? 'badge-muted' : t.status === 'failed' ? 'badge-red' : 'badge-paused'}`}>{t.status}</span></td>
                          <td>{t.method || '—'}</td>
                          <td className="mono muted">{t.paymentId || t.id}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {creating ? (
        <div className="modal-backdrop" onClick={() => !busy && setCreating(false)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={createEvent}>
            <div className="card-title">New broadcast event</div>
            <div className="card-sub" style={{ marginBottom: 14 }}>The event URL is generated randomly and cannot be guessed.</div>
            <div className="field"><label>Title</label><input className="input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Private Q&A — Friday night" maxLength={140} required autoFocus /></div>
            <div className="field"><label>Description</label><textarea className="input" rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="What viewers will get in this broadcast" maxLength={2000} /></div>
            <div className="form-grid">
              <div className="field"><label>Date & time</label><input className="input" type="datetime-local" value={form.startsAt} onChange={(e) => setForm({ ...form, startsAt: e.target.value })} required /></div>
              <div className="field"><label>Ticket price (₹)</label><input className="input" inputMode="decimal" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} required /></div>
            </div>
            <div className="modal-actions">
              <button className="btn btn-ghost" type="button" onClick={() => setCreating(false)} disabled={busy === 'create'}>Cancel</button>
              <button className="btn btn-primary" type="submit" disabled={busy === 'create'}>{busy === 'create' ? 'Creating…' : 'Create event'}</button>
            </div>
          </form>
        </div>
      ) : null}

      {edit ? (
        <div className="modal-backdrop" onClick={() => !busy && setEdit(null)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={saveEdit}>
            <div className="card-title">Edit event</div>
            <div className="card-sub" style={{ marginBottom: 14 }}>Changes apply immediately to the public page.</div>
            <div className="field"><label>Title</label><input className="input" value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} maxLength={140} required autoFocus /></div>
            <div className="field"><label>Description</label><textarea className="input" rows={3} value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} maxLength={2000} /></div>
            <div className="form-grid">
              <div className="field"><label>Date & time</label><input className="input" type="datetime-local" value={edit.startsAt} onChange={(e) => setEdit({ ...edit, startsAt: e.target.value })} required /></div>
              <div className="field"><label>Ticket price (₹)</label><input className="input" inputMode="decimal" value={edit.price} onChange={(e) => setEdit({ ...edit, price: e.target.value })} required /></div>
            </div>
            <div className="modal-actions">
              <button className="btn btn-ghost" type="button" onClick={() => setEdit(null)} disabled={busy === 'edit'}>Cancel</button>
              <button className="btn btn-primary" type="submit" disabled={busy === 'edit'}>{busy === 'edit' ? 'Saving…' : 'Save changes'}</button>
            </div>
          </form>
        </div>
      ) : null}

      {confirmId && detail ? (
        <div className="modal-backdrop" onClick={() => setConfirmId('')}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="card-title">Emergency shutdown</div>
            <div className="card-sub" style={{ marginBottom: 14 }}>This ends "{detail.title}" immediately, disconnects every viewer, and stops any broadcast of this event. Use it if something is going wrong on air.</div>
            <div className="modal-actions">
              <button className="btn btn-ghost" type="button" onClick={() => setConfirmId('')}>Cancel</button>
              <button className="btn btn-danger" type="button" onClick={() => { void act(detail, 'shutdown'); }} disabled={busy !== ''}><Icon name="shield" size={15} /> Shut down now</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
