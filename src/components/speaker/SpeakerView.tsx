import { playProbe } from '../../lib/sync/calibration';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useWakeLock } from '../../hooks/useWakeLock';
import { useSiteOnline } from '../../hooks/useSiteOnline';
import { useConnectionLog } from '../../hooks/useConnectionLog';
import { ConnectionDetails } from './ConnectionDetails';
import { SynchronizedAudioEngine } from '../../lib/sync/audioEngine';
import { PeerSpeakerConnection as SpeakerConnection, type ReceivedPeerAsset } from '../../lib/sync/peerConnection';
import type { ClockEstimate } from '../../lib/sync/connection';
import { decryptLocalAudio, deriveSessionCrypto, parseInvitation, type InvitationData, type SessionCrypto } from '../../lib/sync/crypto/keys';
import { ChimeScheduler, isChimeEvent, RetryableChimePreparationError } from '../../lib/sync/chimeScheduler';
import { createGeneratedStandardChime } from '../../lib/sync/chimeAudio';
import { BUILT_IN_SOUNDS } from '../../lib/sounds';
import { deletePairing, loadPairings, saveSpeakerPairing, touchPairing, type PairingRecord } from '../../lib/sync/pairingStore';
import {
  isSyncUnavailable,
  SPEAKER_PAGE_PATH,
  SPEAKER_PAGE_PATHS,
  SPEAKER_SYNC_DELAY_STORAGE_KEY,
  SPEAKER_SYNC_UNAVAILABLE,
  SYNC_CHIME_MIN_LEAD_MS,
  type SpeakerStatus,
  type SyncMessage,
} from '../../lib/sync/protocol';
import './SpeakerView.css';

interface StoredDeviceSession { sessionId: string; deviceId: string; keyId: string; }
type ReportDiagnostic = (message: string) => void;
const PLAYED_CHIMES_KEY = 'music-chime:speaker-played-chimes:v1';

class PairingExpiredError extends Error {}
class SyncUnavailableError extends Error {
  constructor() { super(SPEAKER_SYNC_UNAVAILABLE); }
}

const PENDING_INVITATION_KEY = 'music-chime:speaker-sync:pending-invitation';
const INVITATION_TTL_MS = 10 * 60_000;

function clearPendingInvitation() {
  try { sessionStorage.removeItem(PENDING_INVITATION_KEY); } catch { /* in-memory pairing still works */ }
}

function captureInvitation(): { invitation: InvitationData | null; error: string } {
  if (!SPEAKER_PAGE_PATHS.includes(window.location.pathname)) return { invitation: null, error: '' };
  const fragment = window.location.hash;
  try {
    if (fragment) {
      clearPendingInvitation();
      const invitation = parseInvitation(fragment);
      try {
        sessionStorage.setItem(PENDING_INVITATION_KEY, JSON.stringify({ fragment, expiresAt: Date.now() + INVITATION_TTL_MS }));
      } catch { /* the invitation can still be retried without reloading */ }
      return { invitation, error: '' };
    }
    const stored = sessionStorage.getItem(PENDING_INVITATION_KEY);
    if (!stored) return { invitation: null, error: '' };
    const pending = JSON.parse(stored) as { fragment: string; expiresAt: number };
    if (typeof pending.fragment === 'string' && pending.expiresAt > Date.now()) {
      return { invitation: parseInvitation(pending.fragment), error: '' };
    }
    clearPendingInvitation();
    return { invitation: null, error: '' };
  } catch (error) {
    clearPendingInvitation();
    return { invitation: null, error: fragment ? '招待URLを読み取れません' : '' };
  } finally {
    if (fragment) window.history.replaceState(null, '', `${SPEAKER_PAGE_PATH}${window.location.search}`);
  }
}

const capturedInvitation = captureInvitation();

const calibrationKey = SPEAKER_SYNC_DELAY_STORAGE_KEY + ':measured';
function hasMeasurement() {
  try { return localStorage.getItem(calibrationKey) === String(readManualDelay()); }
  catch { return false; }
}

function readManualDelay(): number {
  try {
    const value = Number(localStorage.getItem(SPEAKER_SYNC_DELAY_STORAGE_KEY) ?? 0);
    return Number.isFinite(value) ? Math.max(-500, Math.min(500, Math.round(value))) : 0;
  } catch { return 0; }
}

async function requestWithDiagnostics(path: string, init: RequestInit, label: string, report: ReportDiagnostic) {
  report(`HTTPS › ${label}を要求`);
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    report(`HTTPS › ${label}の応答を取得できませんでした`);
    throw error;
  }
  report(`HTTPS › ${label}の応答 HTTP ${response.status}`);
  if (isSyncUnavailable(response.status)) throw new SyncUnavailableError();
  return response;
}

async function exchangeInvite(sessionId: string, inviteToken: string, keyId: string, report: ReportDiagnostic): Promise<StoredDeviceSession> {
  const response = await requestWithDiagnostics('/api/speaker-sync/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ sessionId, inviteToken, keyId }),
  }, '招待認証', report);
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) throw new Error('スピーカー連携サーバーが見つかりません');
  if (response.status === 409) throw new Error('子機の登録枠がいっぱいです。親機で使っていない子機の登録を解除してから、再接続してください。');
  if (response.status === 410) throw new PairingExpiredError('この招待は失効しました。親機で新しいQRコードを表示して読み取ってください。');
  const body = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : '招待URLを確認できません');
  const session = { sessionId: String(body.sessionId), deviceId: String(body.deviceId), keyId: String(body.keyId) };
  if (!session.sessionId || !session.deviceId || !session.keyId || session.keyId !== keyId) throw new Error('子機セッションを取得できませんでした');
  return session;
}

async function reconnectPairing(session: StoredDeviceSession, report?: ReportDiagnostic): Promise<void> {
  const path = '/api/speaker-sync/reconnect';
  const init: RequestInit = {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ role: 'speaker', sessionId: session.sessionId, deviceId: session.deviceId }),
  };
  const response = await (report ? requestWithDiagnostics(path, init, '保存済みペアリングの認証', report) : fetch(path, init));
  if (isSyncUnavailable(response.status)) throw new SyncUnavailableError();
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) throw new Error('スピーカー連携サーバーが見つかりません');
  const body = await response.json() as Record<string, unknown>;
  if (!response.ok) {
    const message = typeof body.error === 'string' ? body.error : '保存したペアリングは失効しています';
    if (response.status === 410) throw new PairingExpiredError(message);
    throw new Error(message);
  }
  if (body.keyId !== session.keyId) throw new PairingExpiredError('保存したペアリングの鍵IDが一致しません');
}

async function clearServerCookie(session: StoredDeviceSession): Promise<void> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8000);
  try {
    await fetch('/api/speaker-sync/reconnect', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ role: 'speaker', sessionId: session.sessionId, deviceId: session.deviceId }),
      signal: controller.signal,
    });
  } catch { /* the remote cookie is cleared on the next authenticated request */ }
  finally { window.clearTimeout(timeout); }
}

function statusLabel(status: string): string {
  switch (status) {
    case 'pairing': return 'ペアリング中';
    case 'connecting': return '接続中';
    case 'lan-connecting': return '端末間の直接接続中';
    case 'reconnecting': return '再接続中';
    case 'clock-syncing': return '時計同期中';
    case 'loading': return '音源準備中';
    case 'waiting': return 'チャイム待機中';
    case 'scheduled': return '再生開始待ち';
    case 'needs-gesture': return '音声出力を有効にしてください';
    case 'ended': return '接続終了';
    case 'error': return 'エラー';
    default: return '接続待機中';
  }
}

function formatMs(value: number | null | undefined): string {
  return Number.isFinite(value) ? `${(value as number).toFixed(1)} ms` : '—';
}

export function SpeakerView() {
  const online = useSiteOnline();
  useEffect(() => {
    const openInvitation = () => {
      if (window.location.hash) window.location.reload();
    };
    window.addEventListener('hashchange', openInvitation);
    return () => window.removeEventListener('hashchange', openInvitation);
  }, []);
  const [status, setStatus] = useState(capturedInvitation.invitation ? 'pairing' : 'idle');
  const [connectionStatus, setConnectionStatus] = useState<SpeakerStatus>('idle');
  const [clock, setClock] = useState<ClockEstimate | null>(null);
  const [serverNowMs, setServerNowMs] = useState(0);
  const [manualDelayMs, setManualDelayMs] = useState(readManualDelay);
  const [measured, setMeasured] = useState(hasMeasurement);
  const [diagnostics, setDiagnostics] = useState({ state: 'unavailable', sampleRate: 0, baseLatencyMs: null as number | null, outputLatencyMs: null as number | null });
  const [error, setError] = useState(capturedInvitation.error);
  const { connectionLog, reportDiagnostic } = useConnectionLog(capturedInvitation.error ? '招待 › 招待情報を読み取れませんでした' : undefined);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [canConnect, setCanConnect] = useState(false);
  const [capabilityError, setCapabilityError] = useState('');
  const [hasSavedSession, setHasSavedSession] = useState(false);
  const [pairingLoaded, setPairingLoaded] = useState(false);
  const [pairingGeneration, setPairingGeneration] = useState(0);
  const [persistentPairing, setPersistentPairing] = useState<boolean | null>(null);
  const connectionRef = useRef<SpeakerConnection | null>(null);
  const engineRef = useRef<SynchronizedAudioEngine | null>(null);
  const clockRef = useRef<ClockEstimate | null>(null);
  const delayRef = useRef(manualDelayMs);
  const audioResumePendingRef = useRef(false);
  const credentialsRef = useRef<StoredDeviceSession | null>(null);
  const sessionCryptoRef = useRef<SessionCrypto | null>(null);
  const lastDecodedAssetRef = useRef<{ asset: ReceivedPeerAsset; buffer: AudioBuffer } | null>(null);
  const builtInRefreshRef = useRef(new Set<string>());
  const pairingRecordRef = useRef<PairingRecord | null>(null);
  const chimeSchedulerRef = useRef<ChimeScheduler<AudioBuffer> | null>(null);
  const playedChimesRef = useRef<{ sessionId: string | undefined; occurrences: Set<number> } | null>(null);
  const pendingChimeEventsRef = useRef<unknown[]>([]);
  const connectionStatusRef = useRef(connectionStatus);
  connectionStatusRef.current = connectionStatus;
  const invitationRef = useRef(capturedInvitation.invitation);
  const invitationAutoJoinStartedRef = useRef(false);
  const { request: requestWakeLock, release: releaseWakeLock } = useWakeLock(connectionStatus === 'connected' && diagnostics.state === 'running');

  const clearExpiredPairing = useCallback(async (session: StoredDeviceSession) => {
    connectionRef.current?.close();
    connectionRef.current = null;
    lastDecodedAssetRef.current = null;
    chimeSchedulerRef.current?.dispose();
    chimeSchedulerRef.current = null;
    pendingChimeEventsRef.current = [];
    void clearServerCookie(session);
    await deletePairing('speaker', session.sessionId, session.deviceId).catch(() => {});
    if (credentialsRef.current?.sessionId === session.sessionId) credentialsRef.current = null;
    if (pairingRecordRef.current?.sessionId === session.sessionId) pairingRecordRef.current = null;
    sessionCryptoRef.current?.secretBytes.fill(0);
    sessionCryptoRef.current = null;
    setHasSavedSession(false);
    setPersistentPairing(null);
    setClock(null);
    clockRef.current = null;
    engineRef.current?.dispose();
    engineRef.current = null;
    setStatus('ended');
    setConnectionStatus('ended');
    setPairingGeneration((generation) => generation + 1);
  }, []);

  const drainPendingChimes = useCallback(() => {
    const scheduler = chimeSchedulerRef.current;
    if (!scheduler || !clockRef.current?.ready) return;
    const pending = pendingChimeEventsRef.current.splice(0);
    pending.forEach((event) => scheduler.receive(event));
  }, []);

  const initializeChimeScheduler = useCallback(() => {
    if (chimeSchedulerRef.current) return;
    const engine = engineRef.current;
    const context = engine?.getAudioContext();
    const sessionId = credentialsRef.current?.sessionId;
    if (!engine || !context || !sessionId) return;
    if (!playedChimesRef.current || playedChimesRef.current.sessionId !== sessionId) {
      let occurrences: number[] = [];
      try {
        const saved = JSON.parse(localStorage.getItem(PLAYED_CHIMES_KEY) ?? 'null');
        if (saved?.sessionId === sessionId && Array.isArray(saved.occurrences)) {
          occurrences = saved.occurrences.slice(-512).filter(Number.isSafeInteger);
        }
      } catch { /* Continue with in-memory playback history. */ }
      playedChimesRef.current = { sessionId, occurrences: new Set(occurrences) };
    }
    const scheduler = new ChimeScheduler<AudioBuffer>({
      clock: () => {
        const offsetMs = clockRef.current?.offsetMs ?? 0;
        return { serverNowMs: performance.now() + offsetMs, clockOffsetMs: offsetMs, manualDelayMs: delayRef.current };
      },
      isOutputRunning: () => engine.getAudioContext()?.state === 'running',
      prepare: async (event, signal) => {
        const context = engine.getAudioContext();
        if (!context) throw new Error('音声出力を利用できません');
        if (event.soundType === 'generated') return createGeneratedStandardChime(context);
        let blob: Blob;
        if (event.soundType === 'encrypted') {
          const credentials = credentialsRef.current;
          const sessionCrypto = sessionCryptoRef.current;
          if (!credentials || !sessionCrypto || !event.assetId || event.keyId !== sessionCrypto.keyId) {
            throw new Error('チャイム音源のペアリング鍵が一致しません');
          }
          const connection = connectionRef.current;
          if (!connection) throw new Error('親機との直接接続がありません');
          const transferred = await connection.waitForAsset(event.assetId, signal);
          if (transferred.descriptor.keyId !== event.keyId) throw new Error('チャイム音源の鍵IDが一致しません');
          const decoded = lastDecodedAssetRef.current;
          if (decoded?.asset === transferred && !signal.aborted) return decoded.buffer;
          const decrypted = await decryptLocalAudio(transferred.ciphertext, transferred.descriptor, sessionCrypto);
          blob = decrypted.blob;
        } else {
          const sound = BUILT_IN_SOUNDS.find((item) => item.id === event.soundId);
          if (!sound) throw new Error('対応していない組み込みチャイムです');
          const refresh = builtInRefreshRef.current.has(sound.id);
          const url = new URL(sound.src, window.location.href);
          if (refresh) url.searchParams.set('speaker-sync', 'refresh');
          try {
            const response = await fetch(url, { signal, cache: refresh ? 'reload' : 'force-cache' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            blob = await response.blob();
          } catch (error) {
            if (signal.aborted) throw error;
            builtInRefreshRef.current.add(sound.id);
            throw new RetryableChimePreparationError('組み込みチャイムを取得できません');
          }
        }
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        let decoded: AudioBuffer;
        try {
          decoded = await context.decodeAudioData(await blob.arrayBuffer());
        } catch (error) {
          if (signal.aborted || event.soundType !== 'built-in') throw error;
          builtInRefreshRef.current.add(event.soundId);
          throw new RetryableChimePreparationError('組み込みチャイムを読み込めません');
        }
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        return decoded;
      },
      schedule: (event, buffer, targetClientTimeMs) => {
        const scheduled = engine.scheduleChime(buffer, targetClientTimeMs, event.gain);
        if (!scheduled) return null;
        const releasePlayback = connectionRef.current?.trackChimePlayback(event, scheduled);
        return {
          hasStarted: scheduled.hasStarted,
          cancel: () => {
            releasePlayback?.();
            scheduled.cancel();
          },
          onEnded: callback => scheduled.onEnded?.(() => {
            releasePlayback?.();
            callback();
          }),
        };
      },
      release: () => {},
      onStatus: (event, status, detail) => {
        const preparationMissed = status === 'skipped' && detail?.startsWith('asset preparation');
        if (status === 'failed' || preparationMissed) {
          reportDiagnostic('音声 › チャイムの準備または再生予約に失敗');
          const message = preparationMissed ? '子機の音源準備がチャイム時刻に間に合いませんでした'
            : detail === 'audio adapter could not reserve the prepared sound' ? '子機でチャイムの再生を予約できませんでした'
              : detail ?? '子機でチャイムを準備できませんでした';
          connectionRef.current?.send('device.error', { chimeEventId: event.eventId, message });
        }
      },
    }, {
      minimumLeadTimeMs: SYNC_CHIME_MIN_LEAD_MS,
      maxConcurrentPreparations: 2,
      playedOccurrences: playedChimesRef.current.occurrences,
      savePlayedOccurrences: (occurrences) => {
        try { localStorage.setItem(PLAYED_CHIMES_KEY, JSON.stringify({ sessionId, occurrences: [...occurrences] })); }
        catch { /* Continue with in-memory playback history. */ }
      },
    });
    chimeSchedulerRef.current = scheduler;
    if (audioResumePendingRef.current) scheduler.setOutputAvailable(false);
    drainPendingChimes();
  }, [drainPendingChimes, reportDiagnostic]);

  const probe = useRef<{ id: string; stop: () => void } | null>(null);
  const lastProbe = useRef(-Infinity);
  const clearProbe = useCallback(() => {
    probe.current?.stop();
    probe.current = null;
  }, []);
  useEffect(() => {
    if (connectionStatus !== 'connected') clearProbe();
  }, [connectionStatus, clearProbe]);
  useEffect(() => () => probe.current?.stop(), []);

  const updateDelay = useCallback((next: number, probeId?: string) => {
    clearProbe();
    setMeasured(!!probeId);
    try {
      if (probeId) localStorage.setItem(calibrationKey, String(next));
      else localStorage.removeItem(calibrationKey);
    } catch { /* Keep the in-memory result for private sessions. */ }
    if (delayRef.current !== next) {
      delayRef.current = next;
      setManualDelayMs(next);
      try { localStorage.setItem(SPEAKER_SYNC_DELAY_STORAGE_KEY, String(next)); } catch { /* best effort */ }
      chimeSchedulerRef.current?.updateManualDelay();
    }
    connectionRef.current?.send('device.calibration', { manualDelayMs: next, probeId });
  }, [clearProbe]);

  const onMessage = useCallback((message: SyncMessage) => {
    if (message.type === 'calibration.probe') {
      const id = message.probeId;
      if (typeof id !== 'string' || !id || id.length > 64) return;
      if (message.action === 'start') {
        const clock = clockRef.current;
        const context = engineRef.current?.getAudioContext();
        const now = performance.now();
        if (!clock?.ready || context?.state !== 'running'
          || now - lastProbe.current < 6000 || typeof message.startAtServerMs !== 'number') return;
        const slot = message.slot;
        if (slot !== undefined && (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 1 || slot > 10)) return;
        const start = message.startAtServerMs - clock.offsetMs;
        if (!Number.isFinite(start) || start - now < 450 || start - now > 2500) return;
        clearProbe();
        lastProbe.current = now;
        const stop = playProbe(context, start, true, slot);
        const timer = window.setTimeout(clearProbe, 12000);
        probe.current = { id, stop: () => { clearTimeout(timer); stop(); } };
      } else if (probe.current?.id === id) {
        clearProbe();
        if (message.action === 'result' && typeof message.delay === 'number'
          && Number.isInteger(message.delay) && Math.abs(message.delay) <= 500) updateDelay(message.delay, id);
      }
      return;
    }
    if (message.type === 'chime.schedule') {
      const event = message.event;
      if (chimeSchedulerRef.current && clockRef.current?.ready) chimeSchedulerRef.current.receive(event);
      else {
        pendingChimeEventsRef.current.push(event);
        if (pendingChimeEventsRef.current.length > 64) pendingChimeEventsRef.current.shift();
      }
    }
    if (message.type === 'chime.cancel') {
      const scheduleId = typeof message.scheduleId === 'string' ? message.scheduleId : '';
      const revision = Number(message.revision);
      if (scheduleId && Number.isInteger(revision)) {
        chimeSchedulerRef.current?.cancelSchedule(scheduleId, revision - 1);
        pendingChimeEventsRef.current = pendingChimeEventsRef.current.filter((value) => {
          if (!isChimeEvent(value) || value.scheduleId !== scheduleId) return true;
          return value.revision >= revision;
        });
      }
    }
    if (message.type === 'session.ended') {
      const credentials = credentialsRef.current;
      if (credentials) void clearExpiredPairing(credentials);
      else {
        setStatus('ended');
        setHasSavedSession(false);
      }
    }
    if (message.type === 'error' && typeof message.message === 'string') {
      setError(message.message);
      setStatus('error');
    }
  }, [clearExpiredPairing, clearProbe, updateDelay]);

  const resumeWithTrustedClock = useCallback((engine: SynchronizedAudioEngine | null, requestClock = false) => {
    if (engine?.getAudioContext()?.state !== 'running') return false;
    const connection = connectionRef.current;
    const duration = connection?.getSyncOutputDuration() ?? 0;
    engine.setSyncOutputDuration(duration);
    if (!audioResumePendingRef.current) return false;
    if (duration <= 0) {
      if (requestClock) connection?.requestFreshClock();
      return false;
    }
    audioResumePendingRef.current = false;
    chimeSchedulerRef.current?.setOutputAvailable(true);
    return true;
  }, []);

  const onClock = useCallback((estimate: ClockEstimate) => {
    const wasReady = clockRef.current?.ready ?? false;
    clockRef.current = estimate;
    setClock(estimate);
    setServerNowMs(performance.now() + estimate.offsetMs);
    if (!estimate.ready && estimate.sampleCount === 0) {
      engineRef.current?.setSyncOutputDuration(0);
      chimeSchedulerRef.current?.dispose();
      chimeSchedulerRef.current = null;
      pendingChimeEventsRef.current = [];
    }
    if (!estimate.ready) return;
    const engine = engineRef.current;
    const resuming = resumeWithTrustedClock(engine);
    if (!wasReady || resuming) {
      setStatus(engine?.getAudioContext()?.state === 'running' ? 'waiting' : 'needs-gesture');
      initializeChimeScheduler();
      drainPendingChimes();
    } else {
      chimeSchedulerRef.current?.updateClock();
    }
  }, [drainPendingChimes, initializeChimeScheduler, resumeWithTrustedClock]);

  useEffect(() => {
    if (!online) {
      reportDiagnostic('ネットワーク › オフライン');
      return;
    }
    let active = true;
    let attempt = 0;
    let retryTimer: number | undefined;
    let request: AbortController | undefined;
    const report = (message: string) => { if (active) reportDiagnostic(message); };
    const checkCapabilities = async () => {
      request = new AbortController();
      const controller = request;
      const timeout = window.setTimeout(() => controller.abort(), 8000);
      try {
        const response = await requestWithDiagnostics('/api/speaker-sync/capabilities',
          { headers: { Accept: 'application/json' }, cache: 'no-store', signal: controller.signal }, '連携サーバーの確認', report);
        const type = response.headers.get('content-type') ?? '';
        if (!response.ok || !type.toLowerCase().includes('application/json')) {
          if (active) setCapabilityError('スピーカー連携サーバーを利用できません');
          return;
        }
        const value = await response.json() as { enabled?: unknown; protocolVersion?: unknown };
        if (!active) return;
        const enabled = value.protocolVersion === 1 && value.enabled === true;
        setCanConnect(enabled);
        setCapabilityError(enabled ? '' : 'このサーバーではスピーカー連携を利用できません');
      } catch {
        if (active) {
          setCanConnect(false);
          reportDiagnostic('連携サーバー › 利用できませんでした');
          setCapabilityError('連携サーバーに接続できませんでした。再試行しています。');
          retryTimer = window.setTimeout(() => { void checkCapabilities(); }, Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5)));
        }
      } finally {
        window.clearTimeout(timeout);
      }
    };
    void checkCapabilities();
    return () => {
      active = false;
      window.clearTimeout(retryTimer);
      request?.abort();
    };
  }, [online, reportDiagnostic]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      const estimate = clockRef.current;
      if (estimate?.ready) setServerNowMs(performance.now() + estimate.offsetMs);
      const engine = engineRef.current;
      if (engine) setDiagnostics(engine.getDiagnostics());
    }, 1000);
    return () => window.clearInterval(interval);
  }, []);

  // WebKit may leave an already unlocked context interrupted after a route
  // change. Try once per interruption or foreground return, never from a timer
  // loop. The normal running handler still gates audio on the current lease.
  useEffect(() => {
    if (status !== 'needs-gesture' || connectionStatus !== 'connected') return;
    const context = engineRef.current?.getAudioContext();
    if (!context || String(context.state) !== 'interrupted') return;
    const recover = () => {
      if (document.visibilityState !== 'visible' || !navigator.onLine
        || engineRef.current?.getAudioContext() !== context
        || String(context.state) !== 'interrupted') return;
      void context.resume().catch(() => {
        reportDiagnostic('音声 › 出力の再開には操作が必要です');
      });
    };
    const timer = window.setTimeout(recover, 400);
    document.addEventListener('visibilitychange', recover);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', recover);
    };
  }, [status, connectionStatus, reportDiagnostic]);

  const ensureAudioEngine = () => {
    let engine = engineRef.current;
    if (!engine) {
      engine = new SynchronizedAudioEngine((audioState) => {
        const currentEngine = engineRef.current;
        if (currentEngine) setDiagnostics(currentEngine.getDiagnostics());
        reportDiagnostic(`音声 › ブラウザーの出力状態 ${audioState}`);
        if (audioState !== 'running') {
          currentEngine?.setSyncOutputDuration(0);
          audioResumePendingRef.current = true;
          chimeSchedulerRef.current?.setOutputAvailable(false);
          if (connectionStatusRef.current === 'connected') setStatus('needs-gesture');
        } else {
          if (resumeWithTrustedClock(currentEngine, true)) {
            setStatus('waiting');
            initializeChimeScheduler();
          }
        }
      }, true);
      engineRef.current = engine;
    }
    return engine;
  };

  const openConnection = useCallback((credentials: StoredDeviceSession) => {
    connectionRef.current?.close();
    lastDecodedAssetRef.current = null;
    const connection = new SpeakerConnection('speaker', credentials.sessionId, credentials.deviceId, onMessage, (nextStatus, reason) => {
      const wasConnected = connectionStatusRef.current === 'connected';
      connectionStatusRef.current = nextStatus;
      setConnectionStatus(nextStatus);
      if (nextStatus === 'connecting' || nextStatus === 'lan-connecting') {
        setStatus(nextStatus);
        if (reason) setError(reason);
      } else if (nextStatus === 'clock-syncing') {
        setStatus('clock-syncing');
        setError('');
      }
      else if (nextStatus === 'connected') {
        if (!wasConnected) {
          connection.send('device.calibration', { manualDelayMs: delayRef.current });
          const audioReady = engineRef.current?.getAudioContext()?.state === 'running';
          setStatus(clockRef.current?.ready ? (audioReady ? 'waiting' : 'needs-gesture') : 'clock-syncing');
          setError('');
        }
      }
      else if (nextStatus === 'reconnecting') {
        setStatus('reconnecting');
        if (reason) setError(reason);
      }
      else if (nextStatus === 'error') {
        engineRef.current?.setSyncOutputDuration(0);
        setStatus('error');
        setError(reason || '親機との通信に失敗しました。再接続してください。');
      }
      else if (nextStatus === 'ended') setStatus('ended');
    }, onClock, reportDiagnostic, async (asset) => {
      const sessionCrypto = sessionCryptoRef.current;
      if (!sessionCrypto || sessionCrypto.sessionId !== credentials.sessionId) {
        throw new Error('チャイム音源のペアリング鍵が一致しません');
      }
      const { blob } = await decryptLocalAudio(asset.ciphertext, asset.descriptor, sessionCrypto);
      try {
        const context = engineRef.current?.getAudioContext();
        const OfflineContext = window.OfflineAudioContext
          ?? (window as Window & { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
        const decoder = context?.state === 'running' ? context : OfflineContext && new OfflineContext(1, 1, 44_100);
        if (!decoder) throw new Error('音声デコーダーを利用できません');
        const buffer = await decoder.decodeAudioData(await blob.arrayBuffer());
        if (connectionRef.current === connection) lastDecodedAssetRef.current = { asset, buffer };
      } catch {
        throw new Error('子機で追加チャイムの音源形式を読み込めません');
      }
    });
    connectionRef.current = connection;
    connection.connect();
  }, [onClock, onMessage, reportDiagnostic]);

  useEffect(() => {
    if (invitationRef.current) {
      setPairingLoaded(true);
      return;
    }
    if (!canConnect || connectionRef.current) return;
    let active = true;
    let retryTimer: number | undefined;
    const attemptRestore = async () => {
      try {
        const records = await loadPairings('speaker');
        for (const record of records) {
          if (!active || connectionRef.current) return;
          const credentials = { sessionId: record.sessionId, deviceId: record.deviceId, keyId: record.keyId };
          try {
            await reconnectPairing(credentials, (message) => { if (active) reportDiagnostic(message); });
          } catch (error) {
            if (!(error instanceof PairingExpiredError)) throw error;
            await deletePairing('speaker', record.sessionId, record.deviceId).catch(() => {});
            continue;
          }
          if (!active || connectionRef.current) return;
          credentialsRef.current = credentials;
          pairingRecordRef.current = record;
          sessionCryptoRef.current = {
            sessionId: record.sessionId,
            keyId: record.keyId,
            secretBytes: new Uint8Array(0),
            audioKey: record.audioKey,
            assetIdentityKey: record.assetIdentityKey,
          };
          setHasSavedSession(true);
          setPersistentPairing(true);
          setError('');
          setStatus('connecting');
          openConnection(credentials);
          void touchPairing(record).catch(() => {});
          return;
        }
        if (active && records.length > 0) {
          setStatus('ended');
          setError('保存したペアリングは失効しています。親機から新しい招待を開いてください。');
        }
      } catch (caught) {
        if (!active) return;
        setStatus('reconnecting');
        setError(caught instanceof Error ? caught.message : '保存済みペアリングに再接続できませんでした');
        retryTimer = window.setTimeout(() => { void attemptRestore(); }, 15_000);
      } finally {
        if (active) setPairingLoaded(true);
      }
    };
    void attemptRestore();
    return () => {
      active = false;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [canConnect, openConnection, pairingGeneration, reportDiagnostic]);

  const connect = useCallback(async (fromUserGesture = true) => {
    setError('');
    setStatus(invitationRef.current ? 'pairing' : 'connecting');
    const engine = fromUserGesture ? ensureAudioEngine() : null;
    let audioUnlocked = false;
    if (engine) {
      audioUnlocked = await engine.unlockFromGesture();
      if (audioUnlocked) {
        setDiagnostics(engine.getDiagnostics());
        initializeChimeScheduler();
        drainPendingChimes();
      }
    }

    try {
      let credentials = credentialsRef.current;
      const invitation = invitationRef.current;
      if (invitation) {
        const derived = await deriveSessionCrypto(invitation.secretBytes, invitation.sessionId, invitation.keyId);
        credentials = await exchangeInvite(invitation.sessionId, invitation.inviteToken, invitation.keyId, reportDiagnostic);
        sessionCryptoRef.current = { ...derived, secretBytes: new Uint8Array(0) };
        invitation.secretBytes.fill(0);
        invitationRef.current = null;
        clearPendingInvitation();
        const saved = await saveSpeakerPairing(sessionCryptoRef.current, credentials.deviceId);
        if (!saved) reportDiagnostic('端末内の保存領域 › ペアリング情報を保存できませんでした');
        setPersistentPairing(saved);
        if (saved) {
          const records = await loadPairings('speaker').catch(() => []);
          pairingRecordRef.current = records.find((record) => record.sessionId === credentials?.sessionId && record.deviceId === credentials.deviceId) ?? null;
        }
      } else if (credentials) {
        await reconnectPairing(credentials, reportDiagnostic);
        const record = pairingRecordRef.current;
        if (record) await touchPairing(record).catch(() => {});
      }
      if (!credentials) throw new Error('親機から招待URLを開いてください。');
      credentialsRef.current = credentials;
      setHasSavedSession(true);
      if (audioUnlocked && engine) setDiagnostics(engine.getDiagnostics());
      openConnection(credentials);
    } catch (caught) {
      const invitation = invitationRef.current;
      if (invitation && caught instanceof PairingExpiredError) {
        invitation.secretBytes.fill(0);
        invitationRef.current = null;
        clearPendingInvitation();
      }
      if (caught instanceof PairingExpiredError && credentialsRef.current) {
        await clearExpiredPairing(credentialsRef.current);
      }
      setStatus('error');
      setError(caught instanceof Error ? caught.message : '子機を接続できませんでした');
    }
  }, [clearExpiredPairing, drainPendingChimes, initializeChimeScheduler, openConnection, reportDiagnostic]);

  useEffect(() => {
    if (!canConnect || !pairingLoaded || !invitationRef.current || invitationAutoJoinStartedRef.current) return;
    invitationAutoJoinStartedRef.current = true;
    void connect(false);
  }, [canConnect, connect, pairingLoaded]);

  const resumeAudio = async () => {
    const engine = ensureAudioEngine();
    if (engine.getAudioContext()?.state !== 'running') audioResumePendingRef.current = true;
    reportDiagnostic('音声 › 出力の有効化を開始');
    if (!(await engine.unlockFromGesture())) {
      reportDiagnostic('音声 › 出力を有効にできませんでした');
      setStatus('needs-gesture');
      return null;
    }
    if (resumeWithTrustedClock(engine, true)) setStatus('waiting');
    initializeChimeScheduler();
    reportDiagnostic('音声 › 出力を有効にしました');
    setDiagnostics(engine.getDiagnostics());
    void requestWakeLock(true);
    return engine;
  };

  const playTestSound = async () => {
    const engine = await resumeAudio();
    const context = engine?.getAudioContext();
    if (engine && context && engine.scheduleChime(createGeneratedStandardChime(context), performance.now() + 150, 0.35, 'local')) return;
    setError('確認音を再生できませんでした。もう一度タップしてください。');
  };

  const leave = async () => {
    const credentials = credentialsRef.current;
    if (!credentials) return;
    try {
      const response = await fetch('/api/speaker-sync/leave', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(credentials),
      });
      if (response.status === 410) {
        await clearExpiredPairing(credentials);
        return;
      }
      if (!response.ok) throw new Error('サーバーへペアリング解除を通知できませんでした');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'ペアリングを解除できませんでした。ネットワークを確認してください。');
      return;
    }
    connectionRef.current?.close();
    connectionRef.current = null;
    chimeSchedulerRef.current?.dispose();
    chimeSchedulerRef.current = null;
    pendingChimeEventsRef.current = [];
    await deletePairing('speaker', credentials.sessionId, credentials.deviceId).catch(() => {});
    pairingRecordRef.current = null;
    engineRef.current?.dispose();
    engineRef.current = null;
    clockRef.current = null;
    credentialsRef.current = null;
    sessionCryptoRef.current?.secretBytes.fill(0);
    sessionCryptoRef.current = null;
    setClock(null);
    setConnectionStatus('idle');
    setStatus('idle');
    setHasSavedSession(false);
    setPersistentPairing(null);
    setError('');
    void releaseWakeLock();
  };

  useEffect(() => {
    if (!online || (connectionStatus !== 'connected' && connectionStatus !== 'reconnecting') || !credentialsRef.current) return;
    const interval = window.setInterval(() => {
      const credentials = credentialsRef.current;
      if (!credentials) return;
      void reconnectPairing(credentials).then(() => {
        const record = pairingRecordRef.current;
        if (record) void touchPairing(record).catch(() => {});
      }).catch(async (caught: unknown) => {
        if (caught instanceof PairingExpiredError) await clearExpiredPairing(credentials);
      });
    }, connectionStatus === 'connected' ? 7 * 24 * 60 * 60 * 1000 : 15_000);
    return () => window.clearInterval(interval);
  }, [clearExpiredPairing, connectionStatus, online]);

  const changeDelay = (amount: number) => updateDelay(Math.max(-500, Math.min(500, manualDelayMs + amount)));
  const resetDelay = () => updateDelay(0);

  useEffect(() => {
    const recordStarted = () => chimeSchedulerRef.current?.recordStartedOccurrences();
    window.addEventListener('pagehide', recordStarted);
    return () => window.removeEventListener('pagehide', recordStarted);
  }, []);

  useEffect(() => () => {
    connectionRef.current?.close();
    chimeSchedulerRef.current?.dispose();
    engineRef.current?.dispose();
    void releaseWakeLock();
  }, [releaseWakeLock]);

  const displayStatus = status;

  const wallTime = clock?.ready
    ? new Date(clock.serverWallClockOriginMs + (serverNowMs - clock.serverMonotonicOriginMs))
    : null;
  const formattedTime = wallTime
    ? new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(wallTime)
    : '—:—:—';
  const audioNeedsGesture = status === 'needs-gesture';
  const connectionInProgress = ['pairing', 'connecting', 'lan-connecting', 'clock-syncing', 'reconnecting'].includes(status);

  return (
    <main className="speaker-view" aria-label="ネットワークスピーカー">
      <div className="speaker-view-content">
        <div className={`speaker-view-state${online && displayStatus === 'waiting' ? ' is-playing' : ''}`} role="status" aria-live="polite">{online ? statusLabel(displayStatus) : 'オフライン'}</div>
        <time className="speaker-clock" dateTime={wallTime?.toISOString()}>{formattedTime}</time>
        <div className="speaker-clock-caption">親機基準時刻</div>
        <dl className="speaker-diagnostics">
          <div><dt>推定同期誤差</dt><dd>—</dd></div>
          <div><dt>RTT</dt><dd>{formatMs(clock?.ready ? clock.rttMs : null)}</dd></div>
          <div><dt>{measured ? '自動補正' : '手動補正'}</dt><dd>{manualDelayMs >= 0 ? '+' : ''}{manualDelayMs} ms</dd></div>
          <div><dt>音声出力</dt><dd>{diagnostics.state}</dd></div>
        </dl>
        {!online && <p className="speaker-view-help">オフライン中はスピーカー連携を利用できません。</p>}
        {online && error && <p className="speaker-view-error" role="alert">{error}</p>}
        {online && !error && capabilityError && <p className="speaker-view-error" role="alert">{capabilityError}</p>}
        {online && !pairingLoaded && !invitationRef.current && <p className="speaker-view-help">保存済みのペアリングを確認しています。</p>}
        {persistentPairing === false && <p className="speaker-view-help">このブラウザーでは鍵を安全に保存できませんでした。一時ペアリング中のため、ページを再読み込みすると招待URLから再参加が必要です。</p>}
        {online && !canConnect && !error && !capabilityError && <p className="speaker-view-help">スピーカー連携サーバーへ接続してください。</p>}
        {canConnect && status === 'pairing' && connectionStatus !== 'connected' && (
          <p className="speaker-view-help">招待を確認し、親機とのペアリングを開始しています。</p>
        )}
        {status === 'connecting' && <p className="speaker-view-help">連携サーバーを通じて親機からの応答を待っています。親機のページを開いたままにしてください。</p>}
        {canConnect && connectionStatus !== 'connected' && !connectionInProgress && (
          <p className="speaker-view-help">{invitationRef.current || credentialsRef.current || hasSavedSession ? 'ボタンを押してスピーカーとして接続します。' : '親機の設定画面から新しい招待URLを開いてください。'}</p>
        )}
        {online && canConnect && !connectionInProgress && (connectionStatus !== 'connected' || status === 'needs-gesture' || status === 'error') && (invitationRef.current || credentialsRef.current || hasSavedSession) && (
          <button type="button" className="speaker-connect-button" onClick={() => void (audioNeedsGesture ? resumeAudio() : connect())}>
            {audioNeedsGesture ? '音声出力を有効にする' : status === 'error' ? '再接続する' : 'スピーカーとして接続'}
          </button>
        )}
        {status === 'reconnecting' && <p className="speaker-view-help">親機に再接続しています。</p>}
        {connectionStatus === 'connected' && <p className="speaker-view-help">{measured ? '測定した補正値を適用中です。出力先を変えたら再測定してください。' : '実際の出音をそろえるには、親機のスピーカー連携で自動補正を実行してください。'}</p>}
        <div className="speaker-view-controls">
          {online && canConnect && connectionStatus === 'reconnecting' && status === 'reconnecting' && hasSavedSession && (
            <button type="button" className="speaker-small-button" onClick={() => {
              connectionRef.current?.close();
              void connect();
            }}>今すぐ再接続</button>
          )}
          {connectionStatus === 'connected' && (
            <button type="button" className="speaker-small-button" onClick={() => void playTestSound()}>確認音を鳴らす</button>
          )}
          {connectionStatus === 'connected' && (
            <button type="button" className="speaker-small-button" onClick={() => setSettingsOpen((value) => !value)} aria-expanded={settingsOpen}>遅延補正</button>
          )}
          {hasSavedSession && connectionStatus !== 'idle' && <button type="button" className="speaker-small-button" disabled={!online} onClick={() => void leave()}>ペアリングを解除</button>}
        </div>
        <ConnectionDetails log={connectionLog} buttonClass="speaker-small-button" />
        {settingsOpen && connectionStatus === 'connected' && (
          <section className="speaker-delay-panel" aria-label="手動遅延補正">
            <div className="speaker-delay-value">{manualDelayMs >= 0 ? '+' : ''}{manualDelayMs} ms</div>
            <div className="speaker-delay-buttons">
              <button type="button" onClick={() => changeDelay(-10)} aria-label="10ミリ秒早める">−10ms</button>
              <button type="button" onClick={() => changeDelay(-1)} aria-label="1ミリ秒早める">−1ms</button>
              <button type="button" onClick={() => changeDelay(1)} aria-label="1ミリ秒遅らせる">+1ms</button>
              <button type="button" onClick={() => changeDelay(10)} aria-label="10ミリ秒遅らせる">+10ms</button>
            </div>
            <button type="button" className="speaker-small-button" onClick={resetDelay}>リセット</button>
          </section>
        )}
      </div>
    </main>
  );
}
