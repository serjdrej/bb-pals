import { useRef, useState } from 'react';
import type { Result } from '../rpc.ts';

export function useTodayAction(reconcile?: () => Promise<void>) {
  const pending = useRef(false);
  const retry = useRef<{ key: string; id: string } | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function run<T>(key: string, action: (requestId: string) => Promise<Result<T>>): Promise<T | undefined> {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    const id = retry.current?.key === key ? retry.current.id : crypto.randomUUID();
    retry.current = { key, id };
    try {
      const response = await action(id);
      retry.current = undefined;
      if (!response.ok) {
        setError(response.message);
        return;
      }
      return response.data;
    } catch {
      setError('Не удалось подтвердить результат запроса. Попробуйте ещё раз.');
    } finally {
      pending.current = false;
      setBusy(false);
      void reconcile?.();
    }
  }

  return { busy, error, run };
}
