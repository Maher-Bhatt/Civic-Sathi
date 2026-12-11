import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { toast } from 'sonner';
import { API_BASE_URL } from '../services/api';

const MUNI_TOKEN_KEY = 'civicsathi_muni_token';

export function useLiveEvents() {
  const queryClient = useQueryClient();
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.EventSource === 'undefined') return;
    if (pathname.startsWith('/login')) return;
    const token = window.localStorage.getItem(MUNI_TOKEN_KEY);
    if (!token) return;

    let closed = false;
    const sse = new EventSource(`${API_BASE_URL}/api/v1/events`);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      sse.onmessage = null;
      sse.onerror = null;
      sse.close();
      window.removeEventListener('pagehide', cleanup);
      window.removeEventListener('beforeunload', cleanup);
    };

    sse.onmessage = (event) => {
      if (closed) return;
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'NEW_COMPLAINT' || data.type === 'STATUS_UPDATE') {
          queryClient.invalidateQueries({ queryKey: ['muni_complaints'] });
          queryClient.invalidateQueries({ queryKey: ['dashboard_kpis'] });
          queryClient.invalidateQueries({ queryKey: ['live_activity'] });
          queryClient.invalidateQueries({ queryKey: ['systemic_issues'] });
          
          if (data.type === 'NEW_COMPLAINT') {
            toast.info(`New complaint received: ${data.category || 'General'}`);
          }
        }
      } catch (err) {
        console.error('Error parsing SSE event data', err);
      }
    };

    sse.onerror = () => {
      if (closed) return;
      if (sse.readyState === EventSource.CLOSED) {
        cleanup();
      }
    };

    window.addEventListener('pagehide', cleanup);
    window.addEventListener('beforeunload', cleanup);

    return cleanup;
  }, [queryClient, pathname]);
}
