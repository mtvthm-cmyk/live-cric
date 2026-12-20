let csrfToken: string | null = null;

export function setCsrf(token: string | null) {
  csrfToken = token;
}

export function getCsrf() {
  return csrfToken;
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type ApiOptions = { method?: string; body?: unknown };

export async function api<T = any>(path: string, opts: ApiOptions = {}): Promise<T> {
  const method = opts.method || 'GET';
  const headers: Record<string, string> = {};
  const init: RequestInit = { method, credentials: 'same-origin', headers };
  if (method !== 'GET' && method !== 'HEAD' && csrfToken) headers['X-CSRF'] = csrfToken;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError('Network error. Check your connection and try again.', 0, 'NETWORK');
  }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json().catch(() => null) : await res.text();
  if (!res.ok) {
    const codeVal = (data && data.error) || `HTTP_${res.status}`;
    const msg = (data && data.message) || defaultMessage(codeVal);
    throw new ApiError(msg, res.status, String(codeVal));
  }
  return data as T;
}

export async function apiUpload<T = any>(path: string, file: Blob, name: string): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': file.type || 'application/octet-stream' };
  if (csrfToken) headers['X-CSRF'] = csrfToken;
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`${path}${sep}name=${encodeURIComponent(name)}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: file,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    const codeVal = (data && data.error) || `HTTP_${res.status}`;
    throw new ApiError((data && data.message) || defaultMessage(String(codeVal)), res.status, String(codeVal));
  }
  return data as T;
}

function defaultMessage(code: string) {
  const map: Record<string, string> = {
    UNAUTHORIZED: 'You need to sign in.',
    MFA_REQUIRED: 'Two-factor authentication is required.',
    FORBIDDEN: 'You do not have permission to do that.',
    NOT_FOUND: 'Not found.',
    RATE_LIMITED: 'Too many attempts. Please wait and try again.',
    BAD_ORIGIN: 'Request blocked for security reasons.',
  };
  return map[code] || `Request failed (${code}).`;
}

export type EventStatus = 'scheduled' | 'live' | 'paused' | 'ended';

export interface AdminEvent {
  id: string;
  slug: string;
  title: string;
  description: string;
  startsAt: string;
  price: number;
  currency: string;
  status: EventStatus;
  enabled: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  live: { startedAt?: string; pausedAt?: string; resumedAt?: string };
  stats: {
    connected: number;
    broadcasting: boolean;
    hasStream: boolean;
    paidViewers: number;
    entitled: number;
    successfulPayments: number;
    pendingPayments: number;
    refunds: number;
    revenue: number;
  };
  links: { event: string; checkout: string };
}

export interface PublicEvent {
  slug: string;
  title: string;
  description: string;
  startsAt: string;
  price: number;
  currency: string;
  status: EventStatus;
  endedAt: string | null;
  hasAccess: boolean;
  viewerCount: number;
  serverTime: number;
  paymentsConfigured: boolean;
  platformName: string;
  supportNote: string;
  allowPrepay: boolean;
  broadcastAvailable: boolean;
}

export function formatMoney(paise: number, withSymbol = true) {
  const rupees = paise / 100;
  const text = Number.isInteger(rupees)
    ? rupees.toLocaleString('en-IN')
    : rupees.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return withSymbol ? `₹${text}` : text;
}

export function formatDateTime(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function toLocalInput(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function statusLabel(status: EventStatus) {
  return status === 'scheduled' ? 'Scheduled' : status === 'live' ? 'Live' : status === 'paused' ? 'Paused' : 'Ended';
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

export function usePath() {
  const [path, setPath] = useStateSafe(window.location.pathname);
  useEffectSafe(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  return path;
}

export function navigate(to: string) {
  if (window.location.pathname === to) return;
  window.history.pushState({}, '', to);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

import { useEffect as useEffectSafe, useState as useStateSafe } from 'react';
