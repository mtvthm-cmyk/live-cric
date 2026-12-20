import { useCallback, useMemo, useState } from 'react';
import { api, ApiError, formatMoney, formatDateTime } from '../lib/api';
import { usePoll, useToast } from '../lib/toast';
import { Icon } from '../lib/icons';

type Txn = {
  id: string;
  eventId: string;
  eventTitle?: string;
  viewerId?: string;
  amount: number;
  currency?: string;
  provider?: string;
  orderId?: string | null;
  paymentId?: string | null;
  method?: string | null;
  status: string;
  createdAt: string;
  paidAt?: string | null;
  note?: string;
};

type Filter = 'all' | 'paid' | 'created' | 'failed' | 'refunded';

export function TransactionsView({ onAuthLost }: { onAuthLost: () => Promise<void> }) {
  const toast = useToast();
  const [txns, setTxns] = useState<Txn[] | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api<{ transactions: Txn[] }>('/api/admin/transactions');
      setTxns(res.transactions || []);
      setErr('');
    } catch (ex) {
      if (ex instanceof ApiError && (ex.status === 401 || ex.code === 'MFA_REQUIRED')) return void onAuthLost();
      setErr(ex instanceof Error ? ex.message : 'Unable to load transactions.');
    }
  }, [onAuthLost]);

  usePoll(load, 6000);

  const totals = useMemo(() => {
    const list = txns || [];
    const paid = list.filter((t) => t.status === 'paid');
    const refunded = list.filter((t) => t.status === 'refunded');
    return {
      revenue: paid.reduce((s, t) => s + t.amount, 0) - refunded.reduce((s, t) => s + (t.amount || 0), 0),
      paid: paid.length,
      pending: list.filter((t) => t.status === 'created').length,
      failed: list.filter((t) => t.status === 'failed').length,
      refunds: refunded.length,
    };
  }, [txns]);

  async function recheck(t: Txn) {
    if (!t.paymentId) return toast.error('No Razorpay payment id is attached yet — this order was never paid.');
    setBusy(t.id);
    try {
      await api(`/api/admin/transactions/${t.id}/recheck`, { method: 'POST', body: {} });
      toast.ok('Checked with Razorpay and updated.');
      await load();
    } catch (ex) {
      if (ex instanceof ApiError && (ex.status === 401 || ex.code === 'MFA_REQUIRED')) return void onAuthLost();
      toast.error(ex instanceof Error ? ex.message : 'Could not recheck this payment.');
    } finally {
      setBusy('');
    }
  }

  if (!txns) {
    return <div className="card">{err ? <div className="alert alert-red">{err}</div> : <div className="centered-page"><div className="spinner" /></div>}</div>;
  }

  const shown = txns.filter((t) => filter === 'all' || t.status === filter);

  return (
    <div className="stack">
      {err ? <div className="alert alert-red">{err}</div> : null}
      <div className="stat-grid stat-grid-4">
        <div className="stat"><div className="stat-label"><Icon name="cash" size={14} /> Net revenue</div><div className="stat-value success">{formatMoney(totals.revenue)}</div><div className="stat-note">Paid minus refunded</div></div>
        <div className="stat"><div className="stat-label"><Icon name="card" size={14} /> Successful payments</div><div className="stat-value">{totals.paid}</div></div>
        <div className="stat"><div className="stat-label"><Icon name="clock" size={14} /> Pending orders</div><div className="stat-value">{totals.pending}</div><div className="stat-note">Checkout opened, not paid</div></div>
        <div className="stat"><div className="stat-label"><Icon name="users" size={14} /> Failed / refunded</div><div className="stat-value">{totals.failed} / {totals.refunds}</div></div>
      </div>

      <div className="card">
        <div className="card-head">
          <div>
            <div className="card-title">Transactions</div>
            <div className="card-sub">Every Razorpay order for your events, newest first</div>
          </div>
          <div className="row">
            {(['all', 'paid', 'created', 'failed', 'refunded'] as Filter[]).map((f) => (
              <button key={f} className={`btn btn-sm ${filter === f ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setFilter(f)} type="button">
                {f === 'all' ? 'All' : f[0].toUpperCase() + f.slice(1)}
              </button>
            ))}
          </div>
        </div>
        {shown.length === 0 ? <div className="empty">No transactions to show.</div> : (
          <div className="table-wrap">
            <table className="tbl">
              <thead><tr><th>Created</th><th>Event</th><th>Amount</th><th>Status</th><th>Method</th><th>Order / Payment</th><th>Viewer</th><th></th></tr></thead>
              <tbody>
                {shown.map((t) => (
                  <tr key={t.id}>
                    <td className="nowrap">{formatDateTime(t.createdAt)}</td>
                    <td>{t.eventTitle || t.eventId}</td>
                    <td><strong>{formatMoney(t.amount)}</strong>{t.status === 'refunded' ? <span className="hint" style={{ marginLeft: 6 }}>refunded</span> : null}</td>
                    <td><span className={`badge ${t.status === 'paid' ? 'badge-green' : t.status === 'failed' ? 'badge-red' : t.status === 'refunded' ? 'badge-muted' : 'badge-paused'}`}>{t.status}</span></td>
                    <td>{t.method || '—'}</td>
                    <td className="mono muted detail-cell">{t.paymentId || t.orderId || t.id}</td>
                    <td className="mono muted">{t.viewerId ? String(t.viewerId).slice(0, 10) : '—'}</td>
                    <td>
                      {t.status === 'created' && t.paymentId ? (
                        <button className="btn btn-ghost btn-sm" onClick={() => recheck(t)} disabled={busy === t.id} type="button">Recheck</button>
                      ) : null}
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
