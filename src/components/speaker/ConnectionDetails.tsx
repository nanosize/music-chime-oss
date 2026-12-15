import { useRef, useState } from 'react';

export function ConnectionDetails({ log, buttonClass }: { log: string[]; buttonClass: string }) {
  const [copyStatus, setCopyStatus] = useState('');
  const logRef = useRef<HTMLTextAreaElement>(null);
  if (!log.length) return null;
  const text = log.join('\n');

  const copyLog = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus('接続ログをコピーしました');
    } catch {
      logRef.current?.select();
      setCopyStatus('ログを選択しました。選択範囲をコピーしてください');
    }
  };

  return (
    <details className="speaker-connection-details">
      <summary>接続の詳細</summary>
      <textarea ref={logRef} aria-label="接続ログ（新しい順）" readOnly rows={6} value={text} />
      <button type="button" className={buttonClass} onClick={() => void copyLog()}>接続ログをコピー</button>
      <span className="speaker-copy-status" aria-live="polite">{copyStatus}</span>
    </details>
  );
}
