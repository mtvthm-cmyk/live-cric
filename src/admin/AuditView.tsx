import { useCallback, useState } from 'react';
import { api, ApiError, formatDateTime } from '../lib/api';
import { usePoll } from '../lib/toast';

type AuditItem = { id: string; type: string; detail?: Record<string, unknown>; at: string; ip?: string | null };

export function AuditView({ onAuthLost }: { onAuthLost: () => Promise<void> }) {
  const [items, setItems] = useState<AuditItem[] | null>(null);
  const [err, setErr] = useState('');
  const [filter, setFilter] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api<{ audit: AuditItem[] }>('/api/admin/audit');
      setItems(res.audit || []);
      setErr('');
    } catch (ex) {
      if (ex instanceof ApiError && (ex.status === 401 || ex.code === 'MFA_REQUIRED')) return void onAuthLost();
      setErr(ex instanceof Error ? ex.message : 'Unable to load security log.');
    }
  }, [onAuthLost]);

  usePoll(load, 8000);

  if (!items) return <div className="card">{err ? <div className="alert alert-red">{err}</div> : <div className="centered-page"><div className="spinner" /></div>}</div>;

  const shown = items.filter((a) => !filter || a.type.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div className="stack">
      {err ? <div className="alert alert-red">{err}</div> : null}
      <div className="card">
        <div className="card-head">
          <div>
            <div className="card-title">Security log</div>
            <div className="card-sub">Last 200 events — sign-ins, broadcasts, payments, access changes and settings</div>
          </div>
          <input className="input input-sm" placeholder="Filter by type…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        {shown.length === 0 ? <div className="empty">No entries.</div> : (
          <div className="table-wrap">
            <table className="tbl">
              <thead><tr><th>When</th><th>Type</th><th>Details</th><th>IP</th></tr></thead>
              <tbody>
                {shown.map((a) => (
                  <tr key={a.id}>
                    <td className="nowrap">{formatDateTime(a.at)}</td>
                    <td><span className="badge badge-muted mono">{a.type}</span></td>
                    <td className="detail-cell">{a.detail ? JSON.stringify(a.detail) : '—'}</td>
                    <td className="mono muted">{a.ip || '—'}</td>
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
