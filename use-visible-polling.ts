import { useEffect, useLayoutEffect, useRef } from 'react';

export function useInboxWakeup(refetch: () => Promise<void>, wake?: { serverNow: number; nextWakeAt: number | null },
  enabled = true, reconcileEvery?: number) {
  const latest = useRef(refetch);
  useLayoutEffect(() => { latest.current = refetch; }, [refetch]);
  useEffect(() => {
    if (!enabled) return;
    let pending = false;
    function refresh() {
      if (document.hidden || pending) return;
      pending = true;
      void latest.current().finally(() => { pending = false; });
    }
    const delay = wake?.nextWakeAt == null ? undefined : Math.min(2 ** 31 - 1, Math.max(0, wake.nextWakeAt - wake.serverNow) + 50);
    const timer = delay === undefined ? undefined : window.setTimeout(refresh, delay);
    const interval = reconcileEvery === undefined ? undefined : window.setInterval(refresh, reconcileEvery);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [enabled, wake?.serverNow, wake?.nextWakeAt, reconcileEvery]);
}

export function useVisiblePolling({
  enabled, interval, refreshKey, read, immediate = true,
}: {
  enabled: boolean;
  interval: number;
  refreshKey: string | number;
  read(signal: AbortSignal): Promise<void>;
  immediate?: boolean;
}) {
  const latest = useRef(read);
  useLayoutEffect(() => { latest.current = read; }, [read]);

  useLayoutEffect(() => {
    if (!enabled) return;
    let timer: number | undefined;
    let request: AbortController | undefined;

    function stop() {
      window.clearTimeout(timer);
      timer = undefined;
      request?.abort();
    }

    async function refresh() {
      stop();
      if (document.hidden) return;
      const current = new AbortController();
      request = current;
      try {
        await latest.current(current.signal);
      } finally {
        // The SDK RPC call has no signal argument. Only the current read can commit or schedule another read.
        if (!current.signal.aborted) timer = window.setTimeout(refresh, interval);
      }
    }

    function onFocus() {
      if (!request || request.signal.aborted || timer !== undefined) void refresh();
    }

    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', onFocus);
    if (immediate) void refresh();
    else if (!document.hidden) timer = window.setTimeout(refresh, interval);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled, interval, refreshKey, immediate]);
}
