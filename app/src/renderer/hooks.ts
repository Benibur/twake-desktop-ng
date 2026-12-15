// Renderer state: everything comes from the main process (which subscribes to the service).
import { useCallback, useEffect, useState } from 'react';
import type { UiState } from '../shared/ipc';
import type { MethodName, ParamsOf, ResultOf } from '../service/contract';

export const twake = () => window.twake;

export function useUiState(): UiState | null {
  const [state, setState] = useState<UiState | null>(null);
  useEffect(() => {
    let alive = true;
    void twake().getState().then(s => { if (alive) setState(s); });
    const off = twake().onState(patch => setState(s => (s ? { ...s, ...patch, args: patch.args ?? s.args } : s)));
    return () => { alive = false; off(); };
  }, []);
  return state;
}

/** Calls a read method, refetches when `deps` change or when the service pushes an event. */
export function useRpc<M extends MethodName>(method: M, params?: ParamsOf<M>, deps: unknown[] = [], refetchOnEvent = true) {
  const [data, setData] = useState<ResultOf<M> | null>(null);
  const [error, setError] = useState<{ code?: number; message: string } | null>(null);
  const key = JSON.stringify(params ?? {});
  const load = useCallback(async () => {
    try { setData(await twake().rpc(method, params)); setError(null); }
    catch (e) { setError({ code: (e as { code?: number }).code, message: (e as Error).message }); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [method, key]);
  useEffect(() => { void load(); }, [load, ...deps]);
  useEffect(() => {
    if (!refetchOnEvent) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = twake().onEvent(() => { clearTimeout(t); t = setTimeout(() => void load(), 100); });
    return () => { clearTimeout(t); off(); };
  }, [load, refetchOnEvent]);
  return { data, error, reload: load, unsupported: error?.code === -32601 };
}

/** Ticks every `ms` so relative times ("il y a 2 min") stay fresh. */
export function useNow(ms = 30000) {
  const [now, setNow] = useState(Date.now() / 1000);
  useEffect(() => { const i = setInterval(() => setNow(Date.now() / 1000), ms); return () => clearInterval(i); }, [ms]);
  return now;
}
