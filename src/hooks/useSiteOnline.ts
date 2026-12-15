import { useEffect, useState } from 'react';

async function checkEndpoint(path: string, method: 'GET' | 'HEAD', mediaType: RegExp, signal: AbortSignal) {
  if (signal.aborted) return false;
  const request = new AbortController();
  const abort = () => request.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timeout = window.setTimeout(abort, 5000);
  try {
    const response = await fetch(path, { method, cache: 'no-store', signal: request.signal });
    return response.ok && mediaType.test(response.headers.get('Content-Type') ?? '');
  } catch {
    return false;
  } finally {
    signal.removeEventListener('abort', abort);
    window.clearTimeout(timeout);
  }
}

export function useSiteOnline(): boolean {
  const [online, setOnline] = useState(navigator.onLine);

  useEffect(() => {
    let pending: AbortController | undefined;
    const check = async () => {
      pending?.abort();
      const current = new AbortController();
      pending = current;
      if (!navigator.onLine) {
        setOnline(false);
        pending = undefined;
        return;
      }
      const reachable = await checkEndpoint(import.meta.env.BASE_URL + 'manifest.webmanifest?offline-check', 'GET', /manifest|json|octet-stream/, current.signal);
      if (pending === current && !current.signal.aborted) {
        setOnline(reachable);
        pending = undefined;
      }
    };
    const checkVisible = () => { if (document.visibilityState === 'visible') void check(); };
    void check();
    const timer = window.setInterval(checkVisible, 20_000);
    window.addEventListener('online', check);
    window.addEventListener('offline', check);
    document.addEventListener('visibilitychange', checkVisible);
    return () => {
      pending?.abort();
      window.clearInterval(timer);
      window.removeEventListener('online', check);
      window.removeEventListener('offline', check);
      document.removeEventListener('visibilitychange', checkVisible);
    };
  }, []);

  return online;
}
