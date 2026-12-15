import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { ConnectionDetails } from './ConnectionDetails';
import type { SpeakerDevice, SpeakerStatus } from '../../lib/sync/protocol';
import './SpeakerSettings.css';

export interface SpeakerSettingsProps {
  active: boolean;
  status: SpeakerStatus;
  inviteUrl: string;
  inviteExpiresAt: number;
  devices: SpeakerDevice[];
  connectionLog: string[];
  error: string;
  persistentPairing: boolean | null;
  serverAvailable: boolean | null;
  serverMessage: string;
  online: boolean;
  relayEnabled: boolean;
  publicAssetsOnly: boolean;
  onEnable: () => void;
  onDisable: () => void;
  onRetryConnection: () => void;
  onRefreshInvite: () => Promise<void>;
  onCalibrate: (ids: string[], signal: AbortSignal, progress: (id: string, retry: number) => void) => Promise<Map<string, number>>;
  onDisconnectDevice: (deviceId: string) => void;
  onHideFeature: () => void;
}

function statusLabel(status: SpeakerStatus): string {
  switch (status) {
    case 'connecting': return '接続中';
    case 'connected': return '接続済み';
    case 'reconnecting': return '再接続中';
    case 'ended': return '接続終了';
    case 'error': return 'エラー';
    default: return '未接続';
  }
}

function formatMs(value: number | null | undefined): string {
  return Number.isFinite(value) ? `${(value as number).toFixed(1)} ms` : '—';
}

export function SpeakerSettings({
  active,
  status,
  inviteUrl,
  inviteExpiresAt,
  devices,
  connectionLog,
  error,
  persistentPairing,
  serverAvailable,
  serverMessage,
  online,
  relayEnabled,
  publicAssetsOnly,
  onEnable,
  onDisable,
  onRetryConnection,
  onRefreshInvite,
  onCalibrate,
  onDisconnectDevice,
  onHideFeature,
}: SpeakerSettingsProps) {
  const [measuring, setMeasuring] = useState('');
  const [report, setReport] = useState('');
  const pending = useRef<AbortController | null>(null);
  const cancel = () => {
    pending.current?.abort();
    pending.current = null;
    setMeasuring('');
    setReport('測定を中止しました。');
  };
  useEffect(() => {
    if (measuring && (status !== 'connected' || !devices.some(d => d.connected && (measuring === 'all' || d.deviceId === measuring)))) cancel();
  }, [devices, measuring, status]);
  useEffect(() => {
    const hide = () => { if (document.hidden && pending.current) cancel(); };
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      pending.current?.abort();
    };
  }, []);
  const numbered = devices.map((device, index) => ({ ...device, number: index + 1 }));
  const connected = numbered.filter(device => device.connected);
  const offline = numbered.filter(device => !device.connected);
  const run = async (ids: string[]) => {
    if (pending.current || !ids.length) return;
    const controller = new AbortController();
    pending.current = controller;
    const name = (id: string) => '子機 ' + (devices.findIndex(d => d.deviceId === id) + 1);
    setMeasuring(ids.length > 1 ? 'all' : ids[0]);
    setReport((ids.length > 1 ? ids.length + '台を同時に' : name(ids[0]) + ' を') + '測定中です。マイクを許可して静かにお待ちください。');
    try {
      const applied = await onCalibrate(ids, controller.signal, (id, retry) => {
        setReport(name(id) + ' を個別に再測定中です（' + retry + '/2回）。');
      });
      if (!controller.signal.aborted) setReport(ids.map(id => applied.has(id)
        ? name(id) + ' に ' + applied.get(id) + ' ms を適用しました。'
        : name(id) + ' の補正を確認できません。音量と接続を確認してください。').join(' '));
    } catch (error) {
      if (!controller.signal.aborted) setReport(error instanceof Error ? error.message : '測定できませんでした。');
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setMeasuring('');
      }
    }
  };
  const [qr, setQr] = useState<{ invite: string; src: string } | null>(null);
  const [copyMessage, setCopyMessage] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const inviteInputRef = useRef<HTMLInputElement>(null);
  const expired = inviteExpiresAt > 0 && inviteExpiresAt <= Date.now();
  const usableUrl = expired ? '' : inviteUrl;

  const renew = useCallback(async () => {
    setRefreshing(true);
    setInviteError('');
    try {
      await onRefreshInvite();
    } catch (error) {
      setInviteError(error instanceof Error ? error.message : '招待URLを再発行できませんでした。');
    } finally {
      setRefreshing(false);
    }
  }, [onRefreshInvite]);

  // This panel mounts when settings open. Check again after Safari resumes.
  useEffect(() => {
    if (!active || !inviteExpiresAt || !online) return;
    let timer: number;
    let disposed = false;
    const check = async () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      const remaining = inviteExpiresAt - Date.now();
      if (remaining > 0) {
        timer = window.setTimeout(check, remaining);
        return;
      }
      await renew();
      if (!disposed) timer = window.setTimeout(check, 30000);
    };
    void check();
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', check);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pageshow', check);
    };
  }, [active, inviteExpiresAt, online, renew]);

  useEffect(() => {
    let activeEffect = true;
    setCopyMessage('');
    setQr(null);
    if (usableUrl) {
      void QRCode.toDataURL(usableUrl, { errorCorrectionLevel: 'H', margin: 2, width: 256, color: { dark: '#18211d', light: '#ffffff' } })
        .then(src => { if (activeEffect) setQr({ invite: usableUrl, src }); })
        .catch(() => { if (activeEffect) setQr(null); });
    }
    return () => { activeEffect = false; };
  }, [usableUrl]);

  const copyInvite = async () => {
    if (!usableUrl || Date.now() >= inviteExpiresAt) return;
    try {
      await navigator.clipboard.writeText(usableUrl);
      setCopyMessage('招待URLをコピーしました');
    } catch {
      inviteInputRef.current?.focus();
      inviteInputRef.current?.select();
      setCopyMessage('URLを選択しました。コピーしてください');
    }
    window.setTimeout(() => setCopyMessage(''), 2600);
  };

  return (
    <section className="speaker-sync-section" aria-labelledby="speakerSyncHeading">
      <div className="speaker-sync-heading settings-section-heading">
        <div>
          <h3 id="speakerSyncHeading" tabIndex={-1}>ネットワークスピーカー</h3>
          <p>{publicAssetsOnly
            ? '親機と子機がこのサイトにアクセスできれば、別のネットワークからも参加できます。予定に追加音源を選ぶと、親機は選んだ音源を、子機は標準チャイムを再生します。'
            : relayEnabled
            ? '親機と子機がこのサイトにアクセスできれば、別のネットワークからも参加できます。同期データと暗号化した追加音源は、接続先サーバーが中継します。'
            : '親機と子機を同じLANにつなぐと、音源と同期データを端末間で直接送信します。端末間通信を遮断するゲストWi-Fiでは接続できません。'}</p>
        </div>
        <span className={`speaker-sync-status status-${status}`} role="status">{statusLabel(status)}</span>
      </div>

      {serverAvailable === false && (
        <p className="speaker-sync-notice" role="status">{serverMessage || 'この公開環境ではスピーカー連携サーバーを利用できません。通常のチャイムは引き続き利用できます。'}</p>
      )}
      {serverAvailable === true && !active && (
        <div className="speaker-sync-actions">
          <button type="button" className="add-button" onClick={onEnable}>スピーカー連携を有効にする</button>
          <p>有効にすると、この端末を親機としてチャイムを同期します。</p>
        </div>
      )}
      {active && (
        <>
          {persistentPairing === false && <p className="speaker-sync-notice" role="status">このブラウザーはペアリング鍵を安全に保存できませんでした。一時ペアリングとして動作します。ページ再読み込み後は新しい招待URLから再参加してください。</p>}
          <div className="speaker-sync-actions">
            {online && status === 'error' && <button type="button" className="json-button" onClick={onRetryConnection}>再接続する</button>}
            <button type="button" className="json-button" disabled={!online} onClick={onDisable}>スピーカー連携を無効にする</button>
            <button type="button" className="json-button" disabled={!online || refreshing} onClick={() => void renew()}>招待URLを再発行</button>
          </div>
          <div className="speaker-invite">
            <div className="speaker-invite-qr">
              {qr?.invite === usableUrl ? <img src={qr.src} alt="子機の招待URLを含むQRコード" /> : <span>{expired && !refreshing ? '有効期限切れ' : 'QRコードを準備中'}</span>}
            </div>
            <div className="speaker-invite-copy">
              <label className="control-label" htmlFor="speakerInviteUrl">子機追加用URL</label>
              <input ref={inviteInputRef} id="speakerInviteUrl" className="speaker-invite-url" type="text" readOnly value={usableUrl} onFocus={(event) => event.currentTarget.select()} />
              <div className="speaker-inline-actions">
                <button type="button" className="json-button" disabled={!usableUrl} onClick={() => void copyInvite()}>URLをコピー</button>
                {usableUrl && inviteExpiresAt > 0 && <span>有効期限 {new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit' }).format(inviteExpiresAt)}</span>}
              </div>
              {inviteError && <p className="speaker-sync-error" role="alert">{inviteError}</p>}
              {copyMessage && <p className="speaker-sync-message" role="status">{copyMessage}</p>}
            </div>
          </div>
          <div className="speaker-device-heading">
            <strong>接続中の子機 {connected.length} 台</strong>
            <span>登録済み {devices.length} 台 / 最大10台</span>
          </div>
          {connected.length > 0 && (
            <p className="speaker-sync-message">親機と子機を近づけてください。約6秒間測定音を鳴らし、補正値を自動で適用します。親機のマイク音声は保存・送信しません。</p>
          )}
          {measuring ? (
            <button type="button" className="json-button" onClick={cancel}>測定を中止</button>
          ) : connected.length > 1 && (
            <div className="speaker-sync-actions">
              <button type="button" className="json-button" disabled={status !== 'connected'} onClick={() => void run(connected.map(device => device.deviceId))}>
                {'一括自動補正'}
              </button>
            </div>
          )}
          {report && <p role="status" className="speaker-sync-message">{report}</p>}
          {devices.length === 0 && (
            <p className="speaker-sync-empty">招待URLを開くと、子機がここに表示されます。</p>
          )}
          {connected.length > 0 && (
            <ul className="speaker-device-list">
              {connected.map(device => (
                <li className="speaker-device-row" key={device.deviceId}>
                  <div className="speaker-device-copy">
                    <strong>子機 {device.number}</strong>
                    <small>RTT {formatMs(device.metrics?.rttMs)} ・ 推定同期誤差 {formatMs(device.metrics?.syncErrorMs)} ・ 手動補正 {device.calibrationMs >= 0 ? '+' : ''}{device.calibrationMs} ms</small>
                    <button type="button" className="json-button" disabled={!!measuring || status !== 'connected'} onClick={() => void run([device.deviceId])}>{'自動補正'}</button>
                    {(device.chimeError || device.audioError) && (
                      <small role="status">{[device.audioError, device.chimeError].filter(Boolean).join(' / ')}</small>
                    )}
                  </div>
                  <button type="button" className="json-button" disabled={!online} onClick={() => void onDisconnectDevice(device.deviceId)}>切断</button>
                </li>
              ))}
            </ul>
          )}
          {offline.length > 0 && (
            <details className="speaker-offline-devices">
              <summary>未接続の端末（{offline.length}台）</summary>
              <ul className="speaker-device-list">
                {offline.map(device => (
                  <li className="speaker-device-row" key={device.deviceId}>
                    <div className="speaker-device-copy"><strong>子機 {device.number}</strong></div>
                    <button type="button" className="json-button" disabled={!online} onClick={() => void onDisconnectDevice(device.deviceId)}>登録解除</button>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {error && <p className="speaker-sync-error" role="alert">{error}</p>}
      <ConnectionDetails log={connectionLog} buttonClass="json-button" />
      <div className="speaker-sync-hide">
        <button type="button" className="json-button" disabled={!online && active} onClick={onHideFeature}>隠し機能を非表示にする</button>
      </div>
    </section>
  );
}
