import React, { createContext, useCallback, useContext, useRef, useState } from 'react';

type Toast = { id: number; kind: 'ok' | 'error' | 'info'; text: string };
type ToastApi = { push: (text: string, kind?: Toast['kind']) => void; ok: (text: string) => void; error: (text: string) => void };

const Ctx = createContext<ToastApi>({ push: () => {}, ok: () => {}, error: () => {} });

export function useToast() {
  return useContext(Ctx);
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);

  const push = useCallback((text: string, kind: Toast['kind'] = 'info') => {
    const id = nextId.current++;
    setToasts((t) => [...t.slice(-3), { id, kind, text }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4200);
  }, []);

  const api: ToastApi = {
    push,
    ok: useCallback((text: string) => push(text, 'ok'), [push]),
    error: useCallback((text: string) => push(text, 'error'), [push]),
  };

  return (
    <Ctx.Provider value={api}>
      {children}
      <div className="toast-wrap" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind === 'error' ? 'error' : t.kind === 'ok' ? 'ok' : ''}`}>
            {t.text}
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export function usePoll(fn: () => void | Promise<void>, ms: number, active = true) {
  React.useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      if (cancelled) return;
      if (document.visibilityState !== 'hidden') {
        try {
          await fn();
        } catch {
          /* polling errors are non-fatal */
        }
      }
      if (!cancelled) timer = window.setTimeout(tick, ms);
    };
    timer = window.setTimeout(tick, ms);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [fn, ms, active]);
}
