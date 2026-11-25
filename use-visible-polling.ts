import { useLayoutEffect, useRef } from 'react';

export function useVisiblePolling({
  enabled, interval, refreshKey, read,
}: {
  enabled: boolean;
  interval: number;
  refreshKey: string | number;
  read(signal: AbortSignal): Promise<void>;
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
    void refresh();
    return () => {
      stop();
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled, interval, refreshKey]);
}
