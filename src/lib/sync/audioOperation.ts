export class AudioOperationTimeout extends Error {}


export function waitForAudioOperation<T>(
  operation: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
  releaseLateResult?: (value: T) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let interrupted = false;
    const cleanup = () => {
      window.clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    };
    const interrupt = (error: Error) => {
      interrupted = true;
      cleanup();
      reject(error);
    };
    const onAbort = () => interrupt(new DOMException('Aborted', 'AbortError'));
    const timeout = window.setTimeout(() => interrupt(new AudioOperationTimeout('音源の処理が時間内に完了しませんでした')), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    void operation.then((value) => {
      if (interrupted) releaseLateResult?.(value);
      else {
        cleanup();
        resolve(value);
      }
    }, (error: unknown) => {
      cleanup();
      reject(error);
    });
  });
}
