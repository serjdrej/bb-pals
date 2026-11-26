import { useLayoutEffect, useRef } from 'react';
import { experimental_useRpcQuery } from '@get-bb/plugin-sdk/app';
import { assistantsRpc } from './rpc.ts';
import { useInboxWakeup } from './use-visible-polling.ts';

export function useInboxCounts(enabled = true) {
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'inboxCounts', input: {}, enabled });
  const fresh = query.data?.ok ? query.data.data : undefined;
  const confirmed = useRef(fresh);
  useLayoutEffect(() => {
    if (fresh) confirmed.current = fresh;
  }, [fresh]);
  return { data: fresh ?? confirmed.current, fresh, error: !!query.error || query.data?.ok === false,
    refetch: query.refetch, isFetching: query.isFetching };
}

export function useAttentionSummary(enabled = true) {
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'attentionSummary', input: {}, enabled });
  const fresh = query.data?.ok ? query.data.data : undefined;
  const confirmed = useRef(fresh);
  useLayoutEffect(() => {
    if (fresh) confirmed.current = fresh;
  }, [fresh]);
  // The SDK also invalidates subscribed reads on BB realtime reconnect.
  useInboxWakeup(query.refetch, fresh, enabled, 60_000);
  return { data: fresh ?? confirmed.current, stale: !!query.error || query.data?.ok === false,
    refetch: query.refetch, isFetching: query.isFetching };
}
