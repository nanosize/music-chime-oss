import { useCallback, useEffect, useRef, useState } from 'react';
import { measure, openMicrophone } from '../lib/sync/calibration';
import { useConnectionLog } from './useConnectionLog';
import { SynchronizedAudioEngine } from '../lib/sync/audioEngine';
import { PeerSpeakerConnection as SpeakerConnection } from '../lib/sync/peerConnection';
import type { ClockEstimate } from '../lib/sync/connection';
import {
  buildInvitationUrl,
  createKeyId,
  createSessionSecret,
  deriveSessionCrypto,
  encryptLocalAudio,
  ensureCryptoAvailable,
  type SessionCrypto,
} from '../lib/sync/crypto/keys';
import type { ChimeEvent } from '../lib/sync/chimeScheduler';
import type { LibrarySound } from '../types';
import { deletePairing, loadLatestPairing, saveHostPairing, touchPairing, unwrapHostSecret } from '../lib/sync/pairingStore';
import {
  isSyncUnavailable,
  SPEAKER_SYNC_UNAVAILABLE,
  type SpeakerDevice,
  type SpeakerStatus,
  type SyncMessage,
} from '../lib/sync/protocol';

interface StoredHostSession { sessionId: string; keyId: string; }

class SyncApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function api(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const response = await fetch(`/api/speaker-sync/${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...init.headers,
    },
    credentials: 'same-origin',
  });
  const contentType = response.headers.get('content-type') ?? '';
  if (isSyncUnavailable(response.status)) throw new SyncApiError(SPEAKER_SYNC_UNAVAILABLE, response.status);
  if (path === 'capabilities' && (response.status === 404 || response.status === 405
    || (response.ok && !contentType.toLowerCase().includes('application/json')))) {
    return { enabled: false };
  }
  if (!contentType.toLowerCase().includes('application/json')) throw new Error('同期サーバーの応答を確認できません');
  const body = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new SyncApiError(typeof body.error === 'string' ? body.error : '同期サーバーに接続できません', response.status);
  return body;
}

function claimSavedHost(sessionId: string): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    const locks = navigator.locks;
    if (!locks) {
      resolve(() => {});
      return;
    }
    void locks.request(`music-chime:sync-host:${sessionId}`, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(null);
        return;
      }
      return new Promise<void>((release) => { resolve(release); });
    }).catch(() => resolve(() => {}));
  });
}

export function useSpeakerHost(restoreSavedSession: boolean) {
  const { connectionLog, reportDiagnostic } = useConnectionLog();
  const [status, setStatus] = useState<SpeakerStatus>('idle');
  const [sessionId, setSessionId] = useState('');
  const [inviteUrl, setInviteUrl] = useState('');
  const [inviteExpiresAt, setInviteExpiresAt] = useState(0);
  const [devices, setDevices] = useState<SpeakerDevice[]>([]);
  const [clock, setClock] = useState<ClockEstimate | null>(null);
  const [serverNowMs, setServerNowMs] = useState(0);
  const [error, setError] = useState('');
  const [persistentPairing, setPersistentPairing] = useState<boolean | null>(null);
  const [assetTtlMs, setAssetTtlMs] = useState(24 * 60 * 60 * 1000);
  const [publicAssetsOnly, setPublicAssetsOnly] = useState(false);
  const calibrationAcks = useRef(new Map<string, (id: string, delay: number) => void>());
  const connectionRef = useRef<SpeakerConnection | null>(null);
  const releaseHostRef = useRef<(() => void) | null>(null);
  const releaseHost = useCallback(() => {
    releaseHostRef.current?.();
    releaseHostRef.current = null;
  }, []);
  const engineRef = useRef<SynchronizedAudioEngine | null>(null);
  const sessionCryptoRef = useRef<SessionCrypto | null>(null);
  const clockRef = useRef<ClockEstimate | null>(null);
  const assetUploadsRef = useRef(new WeakMap<LibrarySound, { connection: SpeakerConnection; promise: Promise<string> }>());
  const unlockAudioEngine = useCallback(async () => {
    engineRef.current ??= new SynchronizedAudioEngine();
    const engine = engineRef.current;
    const running = await engine.unlockFromGesture();
    if (engineRef.current !== engine) return null;
    return running ? engine : null;
  }, []);

  const updateClock = useCallback((value: ClockEstimate) => {
    clockRef.current = value;
    setClock(value);
    setServerNowMs(performance.now() + value.offsetMs);
  }, []);

  const handleMessage = useCallback((message: SyncMessage) => {
    if (message.type === 'session.snapshot') {
      if (Array.isArray(message.devices)) {
        setDevices(message.devices as SpeakerDevice[]);
      }
      return;
    }
    if ((message.type === 'device.connected' || message.type === 'device.registered') && typeof message.deviceId === 'string') {
      const deviceId = message.deviceId;
      const connected = message.type === 'device.connected';
      const connectedAt = typeof message.connectedAt === 'number' ? message.connectedAt : Date.now();
      setDevices((current) => {
        if (!current.some((item) => item.deviceId === deviceId)) {
          return [...current, { deviceId, connected, connectedAt, calibrationMs: 0, metrics: null }];
        }
        return connected
          ? current.map((item) => item.deviceId === deviceId ? { ...item, connected, connectedAt } : item)
          : current;
      });
    }
    if (message.type === 'device.disconnected' && typeof message.deviceId === 'string') {
      const revoked = message.reason === 'speaker-left' || message.reason === 'disconnected-by-host';
      setDevices((current) => revoked
        ? current.filter((item) => item.deviceId !== message.deviceId)
        : current.map((item) => item.deviceId === message.deviceId ? { ...item, connected: false, metrics: null } : item));
    }
    if (message.type === 'device.metrics' && typeof message.deviceId === 'string') {
      setDevices((current) => current.map((item) => item.deviceId === message.deviceId
        ? { ...item, connected: true, metrics: message.metrics as SpeakerDevice['metrics'] }
        : item));
    }
    if (message.type === 'device.error' && typeof message.deviceId === 'string' && typeof message.message === 'string') {
      const errorKey = message.chimeEventId || message.assetId ? 'chimeError' : 'audioError';
      const detail = message.message.slice(0, 256);
      setDevices((current) => current.map((item) => item.deviceId === message.deviceId
        ? { ...item, [errorKey]: detail }
        : item));
    }
    if (message.type === 'device.ready' && typeof message.deviceId === 'string' && message.ready === true) {
      setDevices((current) => current.map((item) => item.deviceId === message.deviceId && item.audioError
        ? { ...item, audioError: undefined }
        : item));
    }
    if (message.type === 'device.calibration' && typeof message.deviceId === 'string' && Number.isFinite(message.manualDelayMs)) {
      if (typeof message.probeId === 'string') {
        calibrationAcks.current.get(message.probeId)?.(message.deviceId, Number(message.manualDelayMs));
      }
      setDevices((current) => current.map((item) => item.deviceId === message.deviceId
        ? { ...item, calibrationMs: Number(message.manualDelayMs) }
        : item));
    }
    if (message.type === 'error' && typeof message.message === 'string') setError(message.message);
    if (message.type === 'session.ended') {
      const current = sessionCryptoRef.current;
      if (current) {
        void deletePairing('host', current.sessionId).catch(() => {});
        void api('reconnect', { method: 'POST', body: JSON.stringify({ role: 'host', sessionId: current.sessionId }) }).catch(() => {});
        current.secretBytes.fill(0);
      }
      sessionCryptoRef.current = null;
      setSessionId('');
      setInviteUrl('');
      setInviteExpiresAt(0);
      setDevices([]);
      setPersistentPairing(null);
      setError('セッションが終了しました。スピーカー連携を再度有効にしてください。');
      engineRef.current?.dispose();
      engineRef.current = null;
      setStatus('ended');
    }
  }, []);

  const connectHost = useCallback((session: StoredHostSession) => {
    connectionRef.current?.close();
    setSessionId(session.sessionId);
    const connection = new SpeakerConnection('host', session.sessionId, '', handleMessage, (nextStatus, reason) => {
      setStatus(nextStatus);
      if (nextStatus === 'ended') releaseHost();
      if (reason && nextStatus === 'error') setError(reason);
      if (nextStatus === 'connected') setError('');
      if (nextStatus === 'error' || nextStatus === 'reconnecting') {
        setDevices([]);
      }
    }, updateClock, reportDiagnostic);
    connectionRef.current = connection;
    connection.connect();
  }, [handleMessage, releaseHost, updateClock, reportDiagnostic]);

  const inviteRequest = useRef<{ session: SessionCrypto; promise: Promise<void> } | null>(null);
  const refreshInvite = useCallback(async () => {
    const session = sessionCryptoRef.current;
    if (!session) throw new Error('有効なスピーカーセッションがありません');
    if (inviteRequest.current?.session === session) return inviteRequest.current.promise;
    const promise = api(`invite?sessionId=${encodeURIComponent(session.sessionId)}`, { method: 'POST', body: '{}' })
      .then(result => {
        if (sessionCryptoRef.current !== session) return;
        const value = String(result.inviteToken ?? '');
        const expiresAt = Number(result.expiresAt);
        if (!value || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
          throw Error('招待URLの有効期限と端末の時刻を確認してください。');
        }
        setInviteUrl(buildInvitationUrl(window.location.origin, session.sessionId, value, session.keyId, session.secretBytes));
        setInviteExpiresAt(expiresAt);
      });
    inviteRequest.current = { session, promise };
    try {
      await promise;
    } finally {
      if (inviteRequest.current?.promise === promise) inviteRequest.current = null;
    }
  }, []);

  useEffect(() => {
    let active = true;
    let retryTimer: number | undefined;
    const restore = async () => {
      let record = null;
      let canReconnect = false;
      try {
        record = await loadLatestPairing('host');
        if (!active || !record) return;
        const capabilities = await api('capabilities', { method: 'GET', cache: 'no-store' });
        if (!active) return;
        setPublicAssetsOnly(capabilities.publicAssetsOnly === true);
        if (capabilities.enabled !== true || capabilities.protocolVersion !== 1) {
          setStatus('idle');
          setError('');
          return;
        }
        if (!releaseHostRef.current) {
          const release = await claimSavedHost(record.sessionId);
          if (!active) {
            release?.();
            return;
          }
          if (!release) {
            setStatus('idle');
            setError('別のタブでスピーカー連携の親機が動作しています。');
            return;
          }
          releaseHostRef.current = release;
        }
        canReconnect = true;
        setStatus('reconnecting');
        const pairing = await api('reconnect', {
          method: 'POST', body: JSON.stringify({ role: 'host', sessionId: record.sessionId }),
        });
        if (!active) return;
        if (pairing.keyId !== record.keyId) throw new SyncApiError('保存した親機ペアリングの鍵IDが一致しません', 410);
        if (Number.isFinite(capabilities.assetTtlMs) && Number(capabilities.assetTtlMs) > 0) setAssetTtlMs(Number(capabilities.assetTtlMs));
        if (sessionCryptoRef.current?.sessionId !== record.sessionId) {
          const secretBytes = await unwrapHostSecret(record);
          if (!active) {
            secretBytes.fill(0);
            return;
          }
          sessionCryptoRef.current = {
            sessionId: record.sessionId,
            keyId: record.keyId,
            secretBytes,
            audioKey: record.audioKey,
            assetIdentityKey: record.assetIdentityKey,
          };
          connectHost({ sessionId: record.sessionId, keyId: record.keyId });
        }
        setPersistentPairing(true);
        await touchPairing(record);
        await refreshInvite();
        if (active) setError('');
      } catch (caught: unknown) {
        if (!active) return;
        const invalid = canReconnect && caught instanceof SyncApiError && caught.status === 410;
        if (record && invalid) {
          releaseHost();
          await deletePairing('host', record.sessionId).catch(() => {});
          if (!active) return;
          sessionCryptoRef.current?.secretBytes.fill(0);
          sessionCryptoRef.current = null;
          setPersistentPairing(false);
          setStatus('ended');
        } else if (record && caught instanceof SyncApiError && isSyncUnavailable(caught.status)) {
          if (!connectionRef.current) releaseHost();
          setStatus('error');
        } else if (record) {
          setPersistentPairing(true);
          setStatus('reconnecting');
          retryTimer = window.setTimeout(() => { void restore(); }, 15_000);
        }
        setError(caught instanceof Error ? caught.message : '親機ペアリングを復元できませんでした');
      }
    };
    if (restoreSavedSession) void restore();
    return () => {
      active = false;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      connectionRef.current?.close();
      connectionRef.current = null;
      releaseHost();
    };
  }, [connectHost, refreshInvite, releaseHost, restoreSavedSession]);

  useEffect(() => {
    if (!sessionId) return;
    const interval = window.setInterval(() => {
      const estimate = clockRef.current;
      if (!estimate?.ready) return;
      setServerNowMs(performance.now() + estimate.offsetMs);
    }, 250);
    return () => window.clearInterval(interval);
  }, [sessionId]);

  useEffect(() => {
    if ((status !== 'connected' && status !== 'reconnecting') || !sessionId) return;
    const interval = window.setInterval(() => {
      void api('reconnect', { method: 'POST', body: JSON.stringify({ role: 'host', sessionId }) })
        .then(async (result) => {
          if (result.keyId !== sessionCryptoRef.current?.keyId) throw new SyncApiError('親機セッションの鍵IDが一致しません', 410);
          const record = await loadLatestPairing('host').catch(() => null);
          if (record?.sessionId === sessionId) await touchPairing(record).catch(() => {});
        })
        .catch(async (caught: unknown) => {
          if (!(caught instanceof SyncApiError) || caught.status !== 410) return;
          await deletePairing('host', sessionId).catch(() => {});
          sessionCryptoRef.current?.secretBytes.fill(0);
          sessionCryptoRef.current = null;
          connectionRef.current?.close();
          connectionRef.current = null;
          releaseHost();
          engineRef.current?.dispose();
          engineRef.current = null;
          setSessionId('');
          setInviteUrl('');
          setInviteExpiresAt(0);
          setDevices([]);
          setPersistentPairing(null);
          setStatus('ended');
          setError('親機ペアリングの有効期限が切れました。もう一度有効にしてください。');
        });
    }, status === 'connected' ? 7 * 24 * 60 * 60 * 1000 : 15_000);
    return () => window.clearInterval(interval);
  }, [releaseHost, sessionId, status]);

  const resetSession = useCallback(() => {
    connectionRef.current?.close();
    connectionRef.current = null;
    releaseHost();
    engineRef.current?.dispose();
    engineRef.current = null;
    sessionCryptoRef.current?.secretBytes.fill(0);
    sessionCryptoRef.current = null;
    clockRef.current = null;
    setStatus('idle');
    setSessionId('');
    setInviteUrl('');
    setInviteExpiresAt(0);
    setDevices([]);
    setClock(null);
    setError('');
    setPersistentPairing(null);
  }, [releaseHost]);

  const enable = useCallback(async () => {
    setError('');
    ensureCryptoAvailable();
    const engine = await unlockAudioEngine();
    if (!engine) throw new Error('このブラウザーで同期音声を有効にできませんでした');
    const capabilities = await api('capabilities', { method: 'GET' });
    if (capabilities.enabled !== true || capabilities.protocolVersion !== 1) {
      throw new Error('このサーバーではスピーカー連携を利用できません');
    }
    setPublicAssetsOnly(capabilities.publicAssetsOnly === true);
    if (Number.isFinite(capabilities.assetTtlMs) && Number(capabilities.assetTtlMs) > 0) setAssetTtlMs(Number(capabilities.assetTtlMs));
    const secretBytes = createSessionSecret();
    const keyId = createKeyId();
    let session: StoredHostSession | null = null;
    try {
      const result = await api('sessions', { method: 'POST', body: JSON.stringify({ keyId }) });
      session = { sessionId: String(result.sessionId), keyId: String(result.keyId) };
      if (!session.sessionId || !session.keyId || session.keyId !== keyId) throw new Error('セッションを作成できませんでした');
      releaseHostRef.current = await claimSavedHost(session.sessionId);
      sessionCryptoRef.current = await deriveSessionCrypto(secretBytes, session.sessionId, keyId);
      connectHost(session);
      setPersistentPairing(await saveHostPairing(sessionCryptoRef.current));
      await refreshInvite();
      setSessionId(session.sessionId);
    } catch (caught) {
      secretBytes.fill(0);
      resetSession();
      if (session?.sessionId) {
        await deletePairing('host', session.sessionId).catch(() => {});
        try { await api(`session?sessionId=${encodeURIComponent(session.sessionId)}`, { method: 'DELETE' }); }
        catch { /* the identified new session will expire on the server */ }
      }
      throw caught;
    }
  }, [connectHost, refreshInvite, resetSession, unlockAudioEngine]);

  const ensureSoundAsset = useCallback((sound: LibrarySound): Promise<string> => {
    const sessionCrypto = sessionCryptoRef.current;
    const connection = connectionRef.current;
    if (!connection || !sessionCrypto || sessionCrypto.sessionId !== sessionId) return Promise.reject(new Error('有効なスピーカーセッションがありません'));
    const uploads = assetUploadsRef.current;
    const existing = uploads.get(sound);
    if (existing?.connection === connection) return existing.promise;
    const promise = encryptLocalAudio({ name: sound.name, blob: sound.blob }, sessionCrypto)
      .then((asset) => {
        if (connectionRef.current !== connection) throw new Error('音源の準備中にセッションが切り替わりました');
        connection.sendAsset({
          assetId: asset.assetId,
          keyId: asset.keyId,
          iv: asset.iv,
          size: asset.ciphertextSize,
          ciphertextHash: asset.ciphertextHash,
          ciphertext: asset.ciphertext,
        });
        return asset.assetId;
      })
      .finally(() => {
        if (uploads.get(sound)?.promise === promise) uploads.delete(sound);
      });
    uploads.set(sound, { connection, promise });
    return promise;
  }, [sessionId]);

  const isChimeAssetCached = useCallback((assetId: string) => connectionRef.current?.isAssetCached(assetId) ?? false, []);

  const publishChimeEvent = useCallback((event: ChimeEvent) => {
    return connectionRef.current?.send('chime.schedule', event as unknown as Record<string, unknown>) ?? false;
  }, []);

  const waitForChimeAssetDelivery = useCallback(async (assetId: string) => {
    const connection = connectionRef.current;
    if (!connection) throw new Error('有効なスピーカーセッションがありません');
    await connection.waitForAssetDelivery(assetId);
    if (connectionRef.current !== connection) throw new Error('音源の準備中にセッションが切り替わりました');
  }, []);

  const publishChimeCancel = useCallback((scheduleId: string, revision: number) => {
    return connectionRef.current?.send('chime.cancel', { scheduleId, revision }) ?? false;
  }, []);

  const calibrate = useCallback(async (ids: string[], signal: AbortSignal,
    progress: (id: string, retry: number) => void) => {
    const connection = connectionRef.current;
    if (!connection || !clockRef.current?.ready || !navigator.onLine || signal.aborted) {
      throw Error('接続と同期が完了してから測定してください。');
    }
    const context = (await unlockAudioEngine())?.getAudioContext();
    if (!context || signal.aborted) throw Error('親機の音声出力を確認してください。');
    const stream = await openMicrophone();
    const applied = new Map<string, number>();
    const attempt = async (targets: string[]) => {
      const probeId = performance.now().toString();
      const waiting = new Map<string, number>();
      const send = (deviceId: string, payload: Record<string, unknown>) =>
        connection === connectionRef.current && connection.send('calibration.probe', { deviceId, probeId, ...payload });
      const started = new Set<string>();
      try {
        const delays = await measure(context, stream, signal, targets.length, start => {
          const clock = clockRef.current;
          if (!clock?.ready) return false;
          targets.forEach((id, index) => {
            if (send(id, { action: 'start', startAtServerMs: start + clock.offsetMs,
              slot: targets.length > 1 ? index + 1 : undefined })) started.add(id);
          });
          return started.size > 0;
        });
        if (signal.aborted || !clockRef.current?.ready
          || connection !== connectionRef.current) throw Error('測定を中止しました。');
        // Confirm application even when the new delay equals the old one.
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            resolve();
          };
          const timer = window.setTimeout(finish, 1800);
          signal.addEventListener('abort', finish);
          calibrationAcks.current.set(probeId, (id, value) => {
            if (waiting.get(id) !== value) return;
            applied.set(id, value);
            waiting.delete(id);
            if (!waiting.size) finish();
          });
          targets.forEach((id, index) => {
            const delay = delays[index];
            if (!started.has(id) || delay === null) return;
            waiting.set(id, delay);
            if (!send(id, { action: 'result', delay })) waiting.delete(id);
          });
          if (!waiting.size) finish();
        });
        return targets.filter((id, index) => started.has(id) && delays[index] === null);
      } finally {
        calibrationAcks.current.delete(probeId);
        for (const id of started) if (!applied.has(id)) send(id, { action: 'cancel' });
      }
    };
    try {
      const missed = await attempt(ids);
      if (ids.length > 1) {
        for (const id of missed) {
          for (let retry = 1; retry <= 2 && !signal.aborted; retry++) {
            progress(id, retry);
            if (!(await attempt([id])).length) break;
          }
        }
      }
      return applied;
    } finally {
      stream.getTracks().forEach(track => track.stop());
    }
  }, [unlockAudioEngine]);

  const disconnectDevice = useCallback(async (deviceId: string) => {
    if (!sessionId) throw new Error('有効なスピーカーセッションがありません');
    await api(`disconnect?sessionId=${encodeURIComponent(sessionId)}`, { method: 'POST', body: JSON.stringify({ deviceId }) });
    setDevices((current) => current.filter((device) => device.deviceId !== deviceId));
  }, [sessionId]);

  const disable = useCallback(async () => {
    if (sessionId) {
      try { await api(`session?sessionId=${encodeURIComponent(sessionId)}`, { method: 'DELETE' }); }
      catch (error) {
        if (!(error instanceof SyncApiError) || error.status !== 410) throw error;
      }
    }
    resetSession();
    if (sessionId) await deletePairing('host', sessionId).catch(() => {});
  }, [resetSession, sessionId]);

  const retryConnection = useCallback(() => connectionRef.current?.connect(), []);
  useEffect(() => () => {
    connectionRef.current?.close();
    engineRef.current?.dispose();
  }, []);

  return {
    active: Boolean(sessionId),
    status,
    sessionId,
    keyId: sessionCryptoRef.current?.keyId ?? '',
    inviteUrl,
    inviteExpiresAt,
    devices,
    connectionLog,
    clock,
    serverNowMs,
    error,
    persistentPairing,
    publicAssetsOnly,
    assetTtlMs,
    ensureSoundAsset,
    isChimeAssetCached,
    waitForChimeAssetDelivery,
    publishChimeEvent,
    publishChimeCancel,
    enable,
    disable,
    reissueInvite: refreshInvite,
    retryConnection,
    calibrate,
    disconnectDevice,
  };
}
