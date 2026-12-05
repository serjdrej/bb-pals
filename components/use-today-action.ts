import { useLocale } from './LocaleContext.tsx';
import { useRef, useState } from 'react';
import type { Result } from '../rpc.ts';

export function useTodayAction(reconcile?: () => Promise<void>) {
  const { t, rpcMessage } = useLocale();
  const pending = useRef(false);
  const retry = useRef<{ key: string; id: string } | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string } | { unconfirmed: true }>();

  async function run<T>(key: string, action: (requestId: string) => Promise<Result<T>>): Promise<T | undefined> {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    const id = retry.current?.key === key ? retry.current.id : crypto.randomUUID();
    retry.current = { key, id };
    try {
      const response = await action(id);
      if (!response.ok) {
        setError({ message: rpcMessage(response) });
        return;
      }
      retry.current = undefined;
      return response.data;
    } catch {
      setError({ unconfirmed: true });
    } finally {
      pending.current = false;
      setBusy(false);
      void reconcile?.();
    }
  }

  return { busy, error: error && ('unconfirmed' in error ? t('confirmRequestFailed') : error.message), run };
}
