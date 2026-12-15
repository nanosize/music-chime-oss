import { useEffect, useState } from 'react';
export const offlineSupported = import.meta.env.PROD && 'serviceWorker' in navigator && 'caches' in window;

export function OfflineSettings() {
  const [shellReady, setShellReady] = useState(false);
  const [shellDelayed, setShellDelayed] = useState(false);
  useEffect(() => {
    if (!offlineSupported) return;
    let active = true;
    const timer = window.setTimeout(() => setShellDelayed(true), 12_000);
    void navigator.serviceWorker.ready.then(() => {
      window.clearTimeout(timer);
      if (active) setShellReady(true);
    });
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, []);

  if (!offlineSupported) return null;
  return (
    <section className="library-section" aria-labelledby="offlineHeading">
      <h3 id="offlineHeading">オフライン利用</h3>
      <div className="sound-row offline-asset">
        <div>画面と標準チャイム</div>
        <button type="button" className="add-button" disabled>{shellReady ? '保存済み' : shellDelayed ? '未確認' : '確認中'}</button>
      </div>
      {!shellReady && <p role="status">{shellDelayed
        ? 'オフライン用の保存を確認できません。オンラインでページを開き直してください。'
        : '画面と標準チャイムを保存しています。'}</p>}

    </section>
  );
}
