import { useCallback, useState } from 'react';

const MAX_ENTRIES = 48;

export function useConnectionLog(initialMessage?: string) {
  const [connectionLog, setConnectionLog] = useState<string[]>(initialMessage ? [initialMessage] : []);
  const reportDiagnostic = useCallback((message: string) => {
    const elapsed = (performance.now() / 1000).toFixed(1);
    setConnectionLog((previous) => [`+${elapsed}s ${message}`, ...previous.slice(0, MAX_ENTRIES - 1)]);
  }, []);
  return { connectionLog, reportDiagnostic };
}
