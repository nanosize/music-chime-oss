import { useCallback, useEffect, useRef } from 'react';

export function useWakeLock(enabled: boolean) {
  const lockRef = useRef<WakeLockSentinel | null>(null);
  const pendingRef = useRef<Promise<boolean> | null>(null);
  const enabledRef = useRef(enabled);
  const pageHiddenRef = useRef(false);
  const retryTimerRef = useRef<number | undefined>(undefined);
  const attemptsRef = useRef(0);

  const dropLock = useCallback(async () => {
    window.clearTimeout(retryTimerRef.current);
    retryTimerRef.current = undefined;
    const lock = lockRef.current;
    lockRef.current = null;
    if (lock && !lock.released) {
      try {
        await lock.release();
      } catch {
        // The browser may have already released the lock.
      }
    }
  }, []);

  const release = useCallback(async () => {
    enabledRef.current = false;
    await dropLock();
  }, [dropLock]);

  const request = useCallback(async function requestLock(fromUserGesture = false): Promise<boolean> {
    if (fromUserGesture) enabledRef.current = true;
    const canRequest = () => enabledRef.current && !pageHiddenRef.current && document.visibilityState === 'visible';
    if (!canRequest()) return false;
    if (lockRef.current && !lockRef.current.released) return true;
    if (!('wakeLock' in navigator)) return false;
    if (pendingRef.current) return pendingRef.current;
    window.clearTimeout(retryTimerRef.current);
    retryTimerRef.current = undefined;

    const retry = () => {
      if (!canRequest() || retryTimerRef.current !== undefined) return;
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(attemptsRef.current++, 5));
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = undefined;
        void requestLock();
      }, delay);
    };

    const pending = (async () => {
      try {
        const lock = await navigator.wakeLock.request('screen');
        if (!canRequest()) {
          await lock.release();
          return false;
        }
        if (lock.released) {
          retry();
          return false;
        }
        attemptsRef.current = 0;
        lockRef.current = lock;
        lock.addEventListener('release', () => {
          if (lockRef.current !== lock) return;
          lockRef.current = null;
          retry();
        }, { once: true });
        return true;
      } catch {
        retry();
        return false;
      }
    })();
    pendingRef.current = pending;
    try {
      return await pending;
    } finally {
      if (pendingRef.current === pending) pendingRef.current = null;
    }
  }, []);

  useEffect(() => {
    enabledRef.current = enabled;
    if (enabled) {
      attemptsRef.current = 0;
      void request();
    }
    else void release();
  }, [enabled, release, request]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        attemptsRef.current = 0;
        void request();
      } else void dropLock();
    };
    const handlePageHide = () => {
      pageHiddenRef.current = true;
      void dropLock();
    };
    const handlePageShow = () => {
      pageHiddenRef.current = false;
      handleVisibilityChange();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
      void release();
    };
  }, [dropLock, release, request]);

  return { request, release };
}
