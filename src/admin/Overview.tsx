import { useCallback, useState } from 'react';
import { api, ApiError, AdminEvent, formatMoney, formatDateTime, statusLabel } from '../lib/api';
import { usePoll } from '../lib/toast';
import { Icon } from '../lib/icons';

type Totals = {
  totalEvents: number;
  liveEvents: number;
  connectedViewers: number;
  paidViewers: number;
  successfulPayments: number;
  revenue: number;
  refunds: number;
  entitledViewers: number;
};

type OverviewData = {
  totals: Totals;
  paymentsConfigured: boolean;
  webhookConfigured: boolean;
  events: AdminEvent[];
  audit: { id: string; type: string; detail?: Record<string, unknown>; at: string; ip?: string | null }[];
};

type Props = {
  onOpenStudio: (id: string) => void;
  onSelectEvent: (id: string) => void;
  onAuthLost: () => Promise<void>;
};

function auditText(a: { type: string; detail?: Record<string, unknown> }) {
  const d = a.detail || {};
  const bits: string[] = [];
  if (d.title) bits.push(String(d.title));
  if (d.reason) bits.push(String(d.reason));
  if (d.action) bits.push(`action: ${String(d.action)}`);
  if (d.scope) bits.push(`scope: ${String(d.scope)}`);
  if (d.amount) bits.push(formatMoney(Number(d.amount)));
  return bits.join(' · ');
}

export function Overview({ onOpenStudio, onSelectEvent, onAuthLost }: Props) {
  const [data, setData] = useState<OverviewData | null>(null);
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api<OverviewData>('/api/admin/overview');
      setData(res);
      setErr('');
    } catch (ex) {
      if (ex instanceof ApiError && (ex.status === 401 || ex.code === 'UNAUTHORIZED' || ex.code === 'MFA_REQUIRED')) {
        void onAuthLost();
        return;
      }
      setErr(ex instanceof Error ? ex.message : 'Unable to load overview.');
    }
  }, [onAuthLost]);

  usePoll(load, 4000);
  // Initial load on mount
  usePoll(load, 1, true);
  if (!data) {
    return (
      <div className="stack">
        {err ? <div className="alert alert-red">{err}</div> : null}
        <div className="centered-page"><div className="spinner" /></div>
      </div>
    );
  }

  const { totals } = data;
  const live = data.events.filter((e) => e.status === 'live' || e.status === 'paused');
  const upcoming = data.events.filter((e) => e.status === 'scheduled').slice(0, 6);
  const others = data.events.filter((e) => e.status === 'ended').slice(0, 6);

  return (
    <div className="stack">
      {err ? <div className="alert alert-red">{err}</div> : null}

      <div className="stat-grid">
        <div className="stat">
          <div className="stat-label"><Icon name="eye" size={14} /> Connected viewers</div>
          <div className="stat-value">{totals.connectedViewers.toLocaleString('en-IN')}</div>
          <div className="stat-note">Watching right now across {totals.liveEvents} active event{totals.liveEvents === 1 ? '' : 's'}</div>
        </div>
        <div className="stat">
          <div className="stat-label"><Icon name="users" size={14} /> Paid viewers</div>
          <div className="stat-value">{totals.paidViewers.toLocaleString('en-IN')}</div>
          <div className="stat-note">{totals.entitledViewers.toLocaleString('en-IN')} active access grants</div>
        </div>
        <div className="stat">
          <div className="stat-label"><Icon name="card" size={14} /> Successful payments</div>
          <div className="stat-value">{totals.successfulPayments.toLocaleString('en-IN')}</div>
          <div className="stat-note">{totals.refunds > 0 ? `${totals.refunds} refunded` : 'No refunds'}</div>
        </div>
        <div className="stat">
          <div className="stat-label"><Icon name="cash" size={14} /> Total revenue</div>
          <div className="stat-value success">{formatMoney(totals.revenue)}</div>
          <div className="stat-note">Net of refunds</div>
        </div>
      </div>

      {!data.paymentsConfigured ? (
        <div className="alert alert-amber">
          <strong>Payments are not connected yet.</strong> Add <span className="mono">RAZORPAY_KEY_ID</span> and <span className="mono">RAZORPAY_KEY_SECRET</span> in Settings → Environment variables to accept UPI, cards and net banking.
          {!data.webhookConfigured ? <> Also add <span className="mono">RAZORPAY_WEBHOOK_SECRET</span> and point the Razorpay webhook to <span className="mono">/api/payments/webhook</span>.</> : null} Until then you can grant access manually from each event.
        </div>
      ) : !data.webhookConfigured ? (
        <div className="alert alert-amber">Razorpay keys are set, but <span className="mono">RAZORPAY_WEBHOOK_SECRET</span> is missing — add it and point the webhook to <span className="mono">/api/payments/webhook</span> so payments confirm even if a viewer closes the tab.</div>
      ) : null}

      <div className="grid-2">
        <div className="card">
          <div className="card-head">
            <div>
              <div className="card-title">On air & active</div>
              <div className="card-sub">Live and paused broadcasts with real audience numbers</div>
            </div>
          </div>
          {live.length === 0 ? <div className="empty">No broadcast is live right now.</div> : (
            <div className="stack">
              {live.map((ev) => (
                <div key={ev.id} className="event-card">
                  <div className="event-card-main">
                    <div className="row-wrap">
                      <span className={`badge ${ev.status === 'live' ? 'badge-live' : 'badge-paused'}`}>
                        {ev.status === 'live' ? <span className="dot" /> : null}{statusLabel(ev.status)}
                      </span>
                      <strong>{ev.title}</strong>
                    </div>
                    <div className="event-meta">
                      <span><Icon name="eye" size={13} /> {ev.stats.connected} connected</span>
                      <span><Icon name="users" size={13} /> {ev.stats.paidViewers} paid</span>
                      <span><Icon name="cash" size={13} /> {formatMoney(ev.stats.revenue)}</span>
                    </div>
                  </div>
                  <div className="row">
                    <button className="btn btn-primary btn-sm" onClick={() => onOpenStudio(ev.id)} type="button">
                      <Icon name="broadcast" size={14} /> Studio
                    </button>
                    <button className="btn btn-ghost btn-sm" onClick={() => onSelectEvent(ev.id)} type="button">Manage</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-head">
            <div>
              <div className="card-title">Recent activity</div>
              <div className="card-sub">Latest owner and system actions</div>
            </div>
          </div>
          {data.audit.length === 0 ? <div className="empty">Nothing logged yet.</div> : (
            <div className="audit-list">
              {data.audit.slice(0, 9).map((a) => (
                <div key={a.id} className="audit-item">
                  <div className="audit-type">{a.type}</div>
                  <div className="audit-detail">{auditText(a)}</div>
                  <div className="audit-time">{formatDateTime(a.at)}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <div>
            <div className="card-title">Scheduled events</div>
            <div className="card-sub">Next broadcasts waiting to go live</div>
          </div>
          <button className="btn btn-ghost btn-sm" onClick={() => onSelectEvent('')} type="button">All events <Icon name="chevron" size={14} /></button>
        </div>
        {upcoming.length === 0 && others.length === 0 ? (
          <div className="empty">No scheduled events. Create your first event in the Events tab.</div>
        ) : (
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr><th>Event</th><th>Status</th><th>Starts</th><th>Price</th><th>Paid</th><th></th></tr>
              </thead>
              <tbody>
                {[...upcoming, ...others].map((ev) => (
                  <tr key={ev.id}>
                    <td><strong>{ev.title}</strong>{!ev.enabled ? <span className="badge badge-muted" style={{ marginLeft: 8 }}>Disabled</span> : null}</td>
                    <td><span className={`badge badge-${ev.status}`}>{statusLabel(ev.status)}</span></td>
                    <td>{formatDateTime(ev.startsAt)}</td>
                    <td>{formatMoney(ev.price)}</td>
                    <td>{ev.stats.paidViewers}</td>
                    <td>
                      <div className="row">
                        <button className="btn btn-ghost btn-sm" onClick={() => onSelectEvent(ev.id)} type="button">Manage</button>
                        <button className="btn btn-ghost btn-sm" onClick={() => onOpenStudio(ev.id)} type="button"><Icon name="broadcast" size={14} /></button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
