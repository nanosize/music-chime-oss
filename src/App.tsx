import { mins, parseInterval, theme } from './lib/interval';
import { Notice, type NoticeData, type NoticeKind } from './components/Notice';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChimeSchedule, ChimeSound, LibrarySound, SettingsBackup } from './types';
import { BUILT_IN_SOUNDS, createId, MAX_CUSTOM_AUDIO_BYTES, MAX_CUSTOM_AUDIO_KILOBYTES, resolveSound } from './lib/sounds';
import {
  deleteSchedule,
  deleteSoundAndUnassign,
  loadSettings,
  patchSchedule,
  putSchedule,
  putSound,
  replaceAllSettings,
  reserveChimeOccurrence,
  type ChimeOccurrenceReservation,
  reuseUnchangedSounds,
  startChimeOnce,
  SETTINGS_CHANGED_EVENT,
  type ChimeSettings,
} from './lib/storage';
import { useWakeLock } from './hooks/useWakeLock';
import { ClockPanel } from './components/ClockPanel';
import { ScheduleDialog } from './components/ScheduleDialog';
import { useSpeakerHost } from './hooks/useSpeakerHost';
import { isSyncUnavailable, SPEAKER_SYNC_UNAVAILABLE, SPEAKER_SYNC_UNLOCKED_KEY, SYNC_CHIME_MIN_LEAD_MS } from './lib/sync/protocol';
import { CHIME_OUTPUT_RECOVERY_MS, ChimeScheduler, SCHEDULED_CHIME_RECOVERY_MS, scheduledOccurrenceMs, type ChimeEvent } from './lib/sync/chimeScheduler';
import { createGeneratedStandardChime, scheduleBufferAtPerformance } from './lib/sync/chimeAudio';
import { requestPlaybackAudioSession } from './lib/playbackAudioSession';
import { useSiteOnline } from './hooks/useSiteOnline';

interface PreparedHostChime {
  buffer: AudioBuffer;
  claim: ChimeOccurrenceReservation;
}

type LocalChimeKind = 'scheduled' | 'preview';

interface LocalChimeSource {
  node: AudioScheduledSourceNode;
  startAt: number;
  stopAt?: number;
}

interface NextChime {
  schedule: ChimeSchedule;
  date: Date;
}

// Allow timer jitter on an armed page, never replay a missed minute.
const CHIME_START_WINDOW_MS = 3000;
const CHIME_RESERVATION_MS = 125_000;
const MAX_CHIME_ATTEMPTS = 3;
const CHIME_PREPARE_TIMEOUT_MS = 10_000;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function occurrenceOnDate(schedule: ChimeSchedule, day: Date, offset = 0): Date {
  const [hours, minutes] = schedule.time.split(':').map(Number);
  const date = new Date(day);
  if (offset) {
    date.setHours(12, 0, 0, 0);
    date.setDate(date.getDate() + offset);
  }
  date.setHours(hours, minutes, 0, 0);
  return date;
}

function occurrenceFor(schedule: ChimeSchedule, now: Date): Date {
  const date = occurrenceOnDate(schedule, now);
  return date <= now ? occurrenceOnDate(schedule, now, 1) : date;
}

function occurrenceKey(schedule: ChimeSchedule, date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}:${schedule.time}`;
}

function displayTime(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function validateSound(name: string, blob: Blob, context: OfflineAudioContext): Promise<void> {
  try {
    const decoded = await context.decodeAudioData(await blob.arrayBuffer());
    if (!decoded.length) throw new Error('empty audio');
  } catch {
    throw new Error(`「${name}」を音源として読み込めませんでした。`);
  }
}

function getNextChime(schedules: ChimeSchedule[], now: Date): NextChime | null {
  return schedules
    .filter((schedule) => schedule.enabled)
    .map((schedule) => ({ schedule, date: occurrenceFor(schedule, now) }))
    .sort((left, right) => left.date.getTime() - right.date.getTime())[0] ?? null;
}

function getPreviousChime(schedules: ChimeSchedule[], now: Date): NextChime | null {
  let previous: NextChime | null = null;
  for (const schedule of schedules) {
    if (!schedule.enabled) continue;
    const today = occurrenceOnDate(schedule, now);
    const date = today > now ? occurrenceOnDate(schedule, now, -1) : today;
    if (!previous || date > previous.date) previous = { schedule, date };
  }
  return previous;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function gainForBuiltInChime(soundId: string): number {
  // The bundled MP3s measure about -13 dBFS and -7 dBFS true peak. Raise them
  // toward -1 dBFS, then use the compressor below to catch transient peaks.
  if (soundId === 'builtin-chime') return 10 ** (12 / 20);
  if (soundId === 'builtin-advanced-chime') return 10 ** (6 / 20);
  return 1;
}

function blobToBase64(blob: Blob): Promise<string> {
  return blob.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
    }
    return btoa(binary);
  });
}

function base64ToBlob(data: string, type: string): Blob {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: type || 'application/octet-stream' });
}

function isIPad(): boolean {
  return /iPad/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isStandaloneApp(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

export default function App() {
  const online = useSiteOnline();
  const [schedules, setSchedules] = useState<ChimeSchedule[]>([]);
  const [sounds, setSounds] = useState<LibrarySound[]>([]);
  const [now, setNow] = useState(() => new Date());
  const [countdownMode, setCountdownMode] = useState(true);
  const [audioReady, setAudioReady] = useState(false);
  const [hasEnabledAudio, setHasEnabledAudio] = useState(false);
  const audioReadyRef = useRef(audioReady);
  // A second tap can arrive before WebKit resolves resume() or React commits.
  const audioToggleVersion = useRef(0);
  const audioEnabling = useRef(false);
  const audioArmedAtRef = useRef(Infinity);
  const pausedAtRef = useRef<number | null>(null);
  const [isIPadDevice] = useState(isIPad);
  const isIPadHomeApp = isIPadDevice && isStandaloneApp();
  const [settingsOpen, setSettingsOpen] = useState<false | 'schedule' | 'speaker'>(false);
  const [speakerSettingsVisible, setSpeakerSettingsVisible] = useState(true);
  const [restoreSavedSpeaker, setRestoreSavedSpeaker] = useState(() => {
    try { return sessionStorage.getItem(SPEAKER_SYNC_UNLOCKED_KEY) === '1'; } catch { return false; }
  });
  const [speakerServerAvailable, setSpeakerServerAvailable] = useState<boolean | null>(null);
  const [speakerServerMessage, setSpeakerServerMessage] = useState('');
  const [speakerRelayEnabled, setSpeakerRelayEnabled] = useState(false);
  const [speakerPublicAssetsOnly, setSpeakerPublicAssetsOnly] = useState(false);
  const [toast, setToast] = useState<NoticeData | null>(null);
  const [loadError, setLoadError] = useState('');
  const [settingsReady, setSettingsReady] = useState(false);
  const settingsRevisionRef = useRef<string | null>(null);
  const settingsRequestRef = useRef(0);
  const settingsChannelRef = useRef<BroadcastChannel | null>(null);
  const [presentationMode, setPresentationMode] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const appRef = useRef<HTMLDivElement>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const [enabledChimeContext, setEnabledChimeContext] = useState<AudioContext | null>(null);
  const [chimeOutputInterrupted, setChimeOutputInterrupted] = useState(false);
  const chimeResumeRef = useRef<Promise<void> | null>(null);
  const resumeChimeOutput = useCallback((context: AudioContext, fromGesture = false) => {
    if (!fromGesture && chimeResumeRef.current) return chimeResumeRef.current;
    requestPlaybackAudioSession();
    let timer: number | undefined;
    let resume: Promise<void>;
    try { resume = context.resume(); }
    catch { return Promise.resolve(); }
    const attempt = Promise.race([
      resume,
      new Promise<void>((resolve) => { timer = window.setTimeout(resolve, 1500); }),
    ]).catch(() => {}).finally(() => {
      window.clearTimeout(timer);
      if (chimeResumeRef.current === attempt) chimeResumeRef.current = null;
    });
    chimeResumeRef.current = attempt;
    return attempt;
  }, []);

  useEffect(() => {
    const context = enabledChimeContext;
    if (!audioReady || !context) return;
    const updateOutput = () => setChimeOutputInterrupted(context.state !== 'running');
    const recover = () => {
      if (document.visibilityState === 'visible' && context.state !== 'running' && context.state !== 'closed') {
        void resumeChimeOutput(context).then(updateOutput);
      }
    };
    updateOutput();
    context.addEventListener('statechange', updateOutput);
    document.addEventListener('visibilitychange', recover);
    window.addEventListener('pageshow', recover);
    window.addEventListener('focus', recover);
    return () => {
      context.removeEventListener('statechange', updateOutput);
      document.removeEventListener('visibilitychange', recover);
      window.removeEventListener('pageshow', recover);
      window.removeEventListener('focus', recover);
    };
  }, [audioReady, enabledChimeContext, resumeChimeOutput]);
  const decodedSoundBuffersRef = useRef(new WeakMap<AudioContext, WeakMap<ChimeSound, Promise<AudioBuffer>>>());
  const activeLocalChimesRef = useRef(new Map<() => void, LocalChimeKind>());
  const toastTimerRef = useRef<number | undefined>(undefined);
  const schedulesRef = useRef(schedules);
  const soundsRef = useRef(sounds);
  const secretTapRef = useRef<number[]>([]);
  const scheduleVersionRef = useRef(new Map<string, { signature: string; sound: ChimeSound | null; revision: number }>());
  const announcedChimeIdsRef = useRef(new Set<string>());
  const reservedChimesRef = useRef(new Map<string, string>());
  const pendingChimeCancelsRef = useRef(new Map<string, number>());
  const chimeSchedulerRef = useRef<ChimeScheduler<PreparedHostChime> | null>(null);
  const previewRef = useRef<{ cancel?: () => void } | null>(null);
  const speakerClockRef = useRef<{ offsetMs: number } | null>(null);
  const assetCacheRef = useRef(new WeakMap<LibrarySound, { assetId: string; uploadedAt: number; promise?: Promise<string> }>());
  const assetUploadFailureAtRef = useRef(new Map<string, number>());
  // An interval ends at the next registered time. Do not carry the last lesson overnight.
  const minute = now.getHours()*60 + now.getMinutes();
  const intervalIndex = schedules.findIndex((s,i)=> i+1<schedules.length &&
    minute>=mins(s.time) && minute<mins(schedules[i+1].time));
  const slot = schedules[intervalIndex];
  const speaker = useSpeakerHost(import.meta.env.MODE === 'server' && restoreSavedSpeaker);
  const speakerTransitionRef = useRef(false);
  speakerClockRef.current = speaker.clock?.ready ? { offsetMs: speaker.clock.offsetMs } : null;

  useEffect(() => {
    if (import.meta.env.MODE !== 'server' || !speakerSettingsVisible || !online) {
      setSpeakerServerAvailable(null);
      setSpeakerServerMessage('');
      return;
    }
    let active = true;
    void fetch('/api/speaker-sync/capabilities', { headers: { Accept: 'application/json' }, cache: 'no-store' })
      .then(async (response) => {
        const contentType = response.headers.get('content-type') ?? '';
        if (isSyncUnavailable(response.status)) throw new Error(SPEAKER_SYNC_UNAVAILABLE);
        if (!response.ok || !contentType.toLowerCase().includes('application/json')) throw new Error('スピーカー連携サーバーが見つかりません');
        const capabilities = await response.json() as { enabled?: unknown; protocolVersion?: unknown; relay?: unknown; publicAssetsOnly?: unknown };
        if (capabilities.protocolVersion !== 1) throw new Error('スピーカー連携プロトコルに対応していません');
        if (active) {
          setSpeakerServerAvailable(capabilities.enabled === true);
          setSpeakerRelayEnabled(capabilities.relay === true);
          setSpeakerPublicAssetsOnly(capabilities.publicAssetsOnly === true);
          setSpeakerServerMessage(capabilities.enabled === true ? '' : 'サーバー管理者がスピーカー連携を無効にしています。');
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        setSpeakerServerAvailable(false);
        setSpeakerServerMessage(errorMessage(error, 'スピーカー連携サーバーを利用できません。'));
      });
    return () => { active = false; };
  }, [online, speakerSettingsVisible]);

  const keepPlaybackAwake = speaker.active;
  const { request: requestWakeLock, release: releaseWakeLock } = useWakeLock(audioReady || keepPlaybackAwake);

  const dismissToast = useCallback(() => {
    window.clearTimeout(toastTimerRef.current);
    setToast(null);
  }, []);
  const showToast = useCallback((message: string, kind: NoticeKind = 'info') => {
    window.clearTimeout(toastTimerRef.current);
    setToast({ message, kind });
    if (kind === 'success' || kind === 'info') {
      toastTimerRef.current = window.setTimeout(dismissToast, 3200);
    }
  }, [dismissToast]);

  const ensureUploadedAsset = useCallback((sound: LibrarySound): Promise<string> => {
    const cache = assetCacheRef.current;
    const cached = cache.get(sound);
    if (cached?.promise) return cached.promise;
    const refreshBeforeMs = Math.max(10_000, speaker.assetTtlMs - 5 * 60_000);
    if (cached?.assetId && speaker.isChimeAssetCached(cached.assetId)
      && Date.now() - cached.uploadedAt < refreshBeforeMs) return Promise.resolve(cached.assetId);
    if (cached && !cached.assetId && cached.uploadedAt > 0 && Date.now() - cached.uploadedAt < 30_000) {
      return Promise.reject(new Error('音源アップロードを再試行します'));
    }
    const promise = speaker.ensureSoundAsset(sound).then((assetId) => {
      cache.set(sound, { assetId, uploadedAt: Date.now() });
      return assetId;
    }, (error: unknown) => {
      cache.set(sound, { assetId: '', uploadedAt: Date.now() });
      throw error;
    });
    cache.set(sound, { assetId: '', uploadedAt: 0, promise });
    return promise;
  }, [speaker.assetTtlMs, speaker.ensureSoundAsset, speaker.isChimeAssetCached]);

  const loadSoundBuffer = useCallback((sound: ChimeSound, context: AudioContext): Promise<AudioBuffer> => {
    let cache = decodedSoundBuffersRef.current.get(context);
    if (!cache) {
      cache = new WeakMap();
      decodedSoundBuffersRef.current.set(context, cache);
    }
    const cached = cache.get(sound);
    if (cached) return cached;

    const controller = new AbortController();
    let deadline: number | undefined;
    const prepare = async () => {
      let data: ArrayBuffer;
      if ('blob' in sound) {
        data = await sound.blob.arrayBuffer();
      } else {
        const response = await fetch(sound.src, { signal: controller.signal });
        if (!response.ok) throw new Error('チャイム音源を読み込めませんでした。');
        data = await response.arrayBuffer();
      }
      return context.decodeAudioData(data);
    };
    const pending = Promise.race([
      prepare(),
      new Promise<never>((_, reject) => {
        deadline = window.setTimeout(() => {
          reject(new Error('チャイム音源の読み込みがタイムアウトしました。'));
          controller.abort();
        }, CHIME_PREPARE_TIMEOUT_MS);
      }),
    ]).finally(() => window.clearTimeout(deadline));
    cache.set(sound, pending);
    void pending.catch(() => {
      if (cache?.get(sound) === pending) cache.delete(sound);
    });
    return pending;
  }, []);

  useEffect(() => {
    if (!speaker.active || !audioReady || !enabledChimeContext) return;
    const context = enabledChimeContext;
    const scheduler = new ChimeScheduler<PreparedHostChime>({
      clock: () => {
        const offsetMs = speakerClockRef.current?.offsetMs ?? 0;
        return { serverNowMs: performance.now() + offsetMs, clockOffsetMs: offsetMs, manualDelayMs: 0 };
      },
      isOutputRunning: () => context.state === 'running',
      prepare: async (event, signal) => {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const schedule = schedulesRef.current.find((row) => row.id === event.scheduleId);
        if (!schedule?.enabled) throw new Error('チャイムの予定が変更されました');
        const sound = resolveSound(schedule.soundId, soundsRef.current);
        if (event.soundType !== 'generated' && sound?.id !== event.soundId) {
          throw new Error('チャイム音源が見つかりません');
        }
        let buffer: AudioBuffer;
        if (sound) {
          // A cancelled reservation releases its preparation slot. The shared
          // decode can still serve the local fallback or a replacement event.
          buffer = await new Promise<AudioBuffer>((resolve, reject) => {
            const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
            signal.addEventListener('abort', onAbort, { once: true });
            void loadSoundBuffer(sound, context).then(resolve, reject)
              .finally(() => signal.removeEventListener('abort', onAbort));
          });
        } else {
          buffer = createGeneratedStandardChime(context);
        }
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const revision = settingsRevisionRef.current;
        if (revision === null || resolveSound(schedule.soundId, soundsRef.current) !== sound) {
          throw new Error('チャイム音源が変更されました');
        }
        const occurrence = scheduledOccurrenceMs(event);
        if (occurrence === undefined) throw new Error('チャイムの予定時刻を確認できません');
        const occurrenceDate = new Date(occurrence);
        // Keep the reservation through the local catch-up window, including
        // when saving the fact that playback started fails.
        const claim = await reserveChimeOccurrence(schedule, occurrenceKey(schedule, occurrenceDate), revision,
          occurrenceDate.getTime() + CHIME_RESERVATION_MS);
        if (typeof claim === 'string') throw new Error('この回のチャイムは予約済みか再生済みです');
        if (signal.aborted) {
          await claim.release();
          throw new DOMException('Aborted', 'AbortError');
        }
        return { buffer, claim };
      },
      schedule: (event, { buffer, claim }, targetClientTimeMs) => {
        const scheduled = scheduleBufferAtPerformance(context, buffer, targetClientTimeMs, event.gain);
        if (!scheduled) return null;
        let cancelled = false;
        return {
          hasStarted: scheduled.hasStarted,
          cancel: () => {
            cancelled = true;
            // Once any audio has rendered, a local fallback would ring twice.
            if (scheduled.hasStarted?.()) void claim.complete().catch(() => {});
            scheduled.cancel();
          },
          onEnded: (callback) => scheduled.onEnded?.(() => {
            if (!cancelled) {
              void claim.complete().catch(() => {}).finally(() => {
                if (reservedChimesRef.current.get(event.scheduleId) === event.eventId) reservedChimesRef.current.delete(event.scheduleId);
              });
            }
            callback();
          }),
        };
      },
      onStatus: (event, status) => {
        if (status === 'scheduled') reservedChimesRef.current.set(event.scheduleId, event.eventId);
        if (status === 'cancelled' || status === 'failed' || status === 'skipped') {
          if (reservedChimesRef.current.get(event.scheduleId) === event.eventId) reservedChimesRef.current.delete(event.scheduleId);
        }
      },
      release: ({ claim }) => { void claim.release().catch(() => {}); },
    }, { minimumLeadTimeMs: SYNC_CHIME_MIN_LEAD_MS, maxConcurrentPreparations: 2 });
    chimeSchedulerRef.current = scheduler;
    const updateOutput = () => {
      scheduler.setOutputAvailable(context.state === 'running');
      if (context.state !== 'running' && context.state !== 'closed'
        && document.visibilityState === 'visible' && scheduler.hasStartedChime()) {
        void resumeChimeOutput(context);
      }
    };
    context.addEventListener('statechange', updateOutput);
    updateOutput();
    return () => {
      context.removeEventListener('statechange', updateOutput);
      scheduler.dispose();
      if (chimeSchedulerRef.current === scheduler) chimeSchedulerRef.current = null;
    };
  }, [audioReady, enabledChimeContext, loadSoundBuffer, resumeChimeOutput, speaker.active]);

  useEffect(() => {
    assetCacheRef.current = new WeakMap();
    announcedChimeIdsRef.current.clear();
    reservedChimesRef.current.clear();
    pendingChimeCancelsRef.current.clear();
    scheduleVersionRef.current.clear();
    return () => {
      previewRef.current?.cancel?.();
      previewRef.current = null;
    };
  }, [speaker.sessionId]);

  useEffect(() => {
    if (!speaker.active) return;
    const versions = scheduleVersionRef.current;
    const seen = new Set<string>();
    schedules.forEach((schedule) => {
      seen.add(schedule.id);
      const signature = `${audioReady && schedule.enabled}:${schedule.time}:${schedule.soundId}`;
      const sound = resolveSound(schedule.soundId, sounds);
      const previous = versions.get(schedule.id);
      if (!previous) versions.set(schedule.id, { signature, sound, revision: 1 });
      else if (previous.signature !== signature || previous.sound !== sound) {
        const revision = previous.revision + 1;
        versions.set(schedule.id, { signature, sound, revision });
        if (!speaker.publishChimeCancel(schedule.id, revision)) pendingChimeCancelsRef.current.set(schedule.id, revision);
        chimeSchedulerRef.current?.cancelSchedule(schedule.id, revision - 1);
      }
    });
    for (const [scheduleId, previous] of versions) {
      if (seen.has(scheduleId)) continue;
      const revision = previous.revision + 1;
      if (!speaker.publishChimeCancel(scheduleId, revision)) pendingChimeCancelsRef.current.set(scheduleId, revision);
      chimeSchedulerRef.current?.cancelSchedule(scheduleId, revision - 1);
      reservedChimesRef.current.delete(scheduleId);
      versions.delete(scheduleId);
    }
    if (speaker.status === 'connected') {
      for (const [scheduleId, revision] of pendingChimeCancelsRef.current) {
        if (speaker.publishChimeCancel(scheduleId, revision)) pendingChimeCancelsRef.current.delete(scheduleId);
      }
    }
  }, [audioReady, schedules, sounds, speaker.active, speaker.publishChimeCancel, speaker.status]);

  const stopLocalChimes = useCallback((kind?: LocalChimeKind) => {
    for (const [stop, playingKind] of activeLocalChimesRef.current) {
      if (!kind || kind === playingKind) stop();
    }
  }, []);

  const removeLocalChime = useCallback((stop: () => void) => {
    activeLocalChimesRef.current.delete(stop);
  }, []);

  const playLocalChime = useCallback((
    context: AudioContext,
    kind: LocalChimeKind,
    sources: LocalChimeSource[],
    graph: AudioNode[],
    duration: number,
  ): Promise<boolean> => {
    const onset = sources[0].startAt;
    return new Promise<boolean>((resolve, reject) => {
      let sourceStarted = false;
      let rendered = false;
      let completedSources = 0;
      let renderCheck: number | undefined;
      let cleanupDeadline: number | undefined;
      let recoverUntil: number | undefined;
      let recoveryDelay = 3000;
      const checkRendered = () => {
        if (!rendered && sourceStarted && context.currentTime > onset) {
          rendered = true;
          resolve(true);
        }
      };
      const finish = () => {
        if (!activeLocalChimesRef.current.has(stop)) return;
        checkRendered();
        window.clearInterval(renderCheck);
        window.clearTimeout(cleanupDeadline);
        context.removeEventListener('statechange', checkOutput);
        for (const { node } of sources) node.removeEventListener('ended', ended);
        for (const node of graph) node.disconnect();
        removeLocalChime(stop);
        resolve(rendered);
      };
      const stop = () => {
        finish();
        for (const { node } of sources) {
          try { node.stop(); } catch { /* Source may not have started or may have ended. */ }
        }
      };
      const watchForCompletion = () => {
        const cleanupAt = onset + duration + 3;
        window.clearTimeout(cleanupDeadline);
        cleanupDeadline = window.setTimeout(() => {
          // The browser's timers can advance while the hardware clock stalls.
          if (context.currentTime < cleanupAt) watchForCompletion();
          else stop();
        }, Math.max(50, (cleanupAt - context.currentTime) * 1000));
      };
      const recoverOutput = () => {
        if (context.state === 'running' || context.state === 'closed') {
          checkOutput();
          return;
        }
        const remaining = (recoverUntil ?? 0) - performance.now();
        if (remaining <= 0) {
          stop();
          return;
        }
        if (document.visibilityState === 'visible') void resumeChimeOutput(context);
        cleanupDeadline = window.setTimeout(recoverOutput, Math.min(recoveryDelay, remaining));
        recoveryDelay = Math.min(recoveryDelay * 2, 30_000);
      };
      const checkOutput = () => {
        if (context.state === 'running') {
          if (recoverUntil !== undefined) {
            recoverUntil = undefined;
            recoveryDelay = 3000;
            watchForCompletion();
          }
          return;
        }
        checkRendered();
        if (kind !== 'scheduled' || !rendered || context.state === 'closed') {
          stop();
        } else if (recoverUntil === undefined) {
          recoverUntil = performance.now() + SCHEDULED_CHIME_RECOVERY_MS;
          window.clearTimeout(cleanupDeadline);
          recoverOutput();
        }
      };
      const ended = () => {
        if (++completedSources === sources.length) {
          rendered = true;
          resolve(true);
          finish();
        }
      };
      activeLocalChimesRef.current.set(stop, kind);
      context.addEventListener('statechange', checkOutput);
      const renderDeadline = performance.now() + 1500;
      renderCheck = window.setInterval(() => {
        checkOutput();
        checkRendered();
        if (rendered) window.clearInterval(renderCheck);
        else if (performance.now() >= renderDeadline) stop();
      }, 30);
      watchForCompletion();
      try {
        for (const { node, startAt, stopAt } of sources) {
          if (!activeLocalChimesRef.current.has(stop)) break;
          node.addEventListener('ended', ended, { once: true });
          node.start(startAt);
          sourceStarted = true;
          if (stopAt !== undefined && activeLocalChimesRef.current.has(stop)) node.stop(stopAt);
        }
      } catch (error) {
        checkRendered();
        if (!rendered) reject(error);
        stop();
      }
    });
  }, [removeLocalChime, resumeChimeOutput]);

  const startStandardChime = useCallback((context: AudioContext, kind: LocalChimeKind) => {
    stopLocalChimes('preview');
    const start = context.currentTime + 0.03;
    const compressor = context.createDynamicsCompressor();
    compressor.threshold.setValueAtTime(-7, start);
    compressor.knee.setValueAtTime(6, start);
    compressor.ratio.setValueAtTime(6, start);
    compressor.attack.setValueAtTime(0.003, start);
    compressor.release.setValueAtTime(0.16, start);
    compressor.connect(context.destination);
    const graph: AudioNode[] = [compressor];
    const sources = [659.25, 783.99, 987.77].map((frequency, index) => {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const onset = start + index * 0.24;
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(frequency, onset);
      gain.gain.setValueAtTime(0.0001, onset);
      gain.gain.linearRampToValueAtTime(0.5, onset + 0.035);
      gain.gain.exponentialRampToValueAtTime(0.0001, onset + 0.52);
      oscillator.connect(gain);
      gain.connect(compressor);
      graph.push(oscillator, gain);
      return { node: oscillator, startAt: onset, stopAt: onset + 0.54 };
    });
    return playLocalChime(context, kind, sources, graph, 1.1);
  }, [playLocalChime, stopLocalChimes]);

  const previewStandardChime = useCallback(async (isCurrent: () => boolean): Promise<boolean> => {
    let context = audioContextRef.current;
    if (!context || context.state === 'closed') {
      const AudioContextClass = window.AudioContext
        ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioContextClass) {
        try {
          context = new AudioContextClass();
          audioContextRef.current = context;
        } catch {
          context = null;
        }
      }
    }
    if (!context) {
      showToast('このブラウザーでは標準チャイムを試聴できません。', 'error');
      return false;
    }
    if (context.state !== 'running') await resumeChimeOutput(context, true);
    if (!isCurrent()) return false;
    if (context.state !== 'running') {
      showToast('標準チャイムを試聴できませんでした。もう一度試してください。', 'error');
      return false;
    }
    try { return await startStandardChime(context, 'preview'); }
    catch {
      if (isCurrent()) showToast('標準チャイムを試聴できませんでした。もう一度試してください。', 'error');
      return false;
    }
  }, [resumeChimeOutput, showToast, startStandardChime]);

  const refreshSettings = useCallback(async (): Promise<boolean> => {
    const request = ++settingsRequestRef.current;
    try {
      const stored: ChimeSettings = await loadSettings();
      if (settingsRequestRef.current !== request) return true;
      if (settingsRevisionRef.current !== stored.revision) {
        settingsRevisionRef.current = stored.revision;
        schedulesRef.current = stored.schedules;
        const refreshedSounds = reuseUnchangedSounds(stored.sounds, soundsRef.current);
        soundsRef.current = refreshedSounds;
        setSchedules(stored.schedules);
        setSounds(refreshedSounds);
      }
      setLoadError('');
      setSettingsReady(true);
      return true;
    } catch (error) {
      if (settingsRequestRef.current === request && settingsRevisionRef.current === null) {
        setLoadError(errorMessage(error, '設定を読み込めませんでした。'));
      }
      return false;
    }
  }, []);

  const settingsChanged = useCallback(async () => {
    settingsChannelRef.current?.postMessage(SETTINGS_CHANGED_EVENT);
    try { localStorage.setItem(SETTINGS_CHANGED_EVENT, createId()); } catch { /* BroadcastChannel can still notify peers. */ }
    await refreshSettings();
  }, [refreshSettings]);

  useEffect(() => {
    let active = true;
    let retryTimer: number | undefined;
    const reload = async () => {
      window.clearTimeout(retryTimer);
      if (!await refreshSettings() && active) retryTimer = window.setTimeout(reload, 3000);
    };
    const recover = () => {
      if (document.visibilityState === 'visible') void reload();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === SETTINGS_CHANGED_EVENT) void reload();
    };
    let channel: BroadcastChannel | null = null;
    try { channel = new BroadcastChannel(SETTINGS_CHANGED_EVENT); } catch { /* Use the storage event on earlier browsers. */ }
    settingsChannelRef.current = channel;
    channel?.addEventListener('message', reload);
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', recover);
    window.addEventListener('focus', recover);
    document.addEventListener('visibilitychange', recover);
    void reload();
    return () => {
      active = false;
      ++settingsRequestRef.current;
      settingsChannelRef.current = null;
      channel?.close();
      window.clearTimeout(retryTimer);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', recover);
      window.removeEventListener('focus', recover);
      document.removeEventListener('visibilitychange', recover);
    };
  }, [refreshSettings]);

  useEffect(() => {
    const updateNow = () => setNow(new Date());
    const intervalId = window.setInterval(updateNow, 1000);
    document.addEventListener('visibilitychange', updateNow);
    window.addEventListener('focus', updateNow);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', updateNow);
      window.removeEventListener('focus', updateNow);
      window.clearTimeout(toastTimerRef.current);
      stopLocalChimes();
      void releaseWakeLock();
      const context = audioContextRef.current;
      audioContextRef.current = null;
      if (context && context.state !== 'closed') void context.close().catch(() => {});
    };
  }, [releaseWakeLock, stopLocalChimes]);

  const startSoundBuffer = useCallback((context: AudioContext, buffer: AudioBuffer, soundId: string, kind: LocalChimeKind) => {
    stopLocalChimes('preview');
    const source = context.createBufferSource();
    const gain = context.createGain();
    const compressor = context.createDynamicsCompressor();
    const now = context.currentTime;
    source.buffer = buffer;
    gain.gain.setValueAtTime(gainForBuiltInChime(soundId), now);
    compressor.threshold.setValueAtTime(-1, now);
    compressor.knee.setValueAtTime(0, now);
    compressor.ratio.setValueAtTime(12, now);
    compressor.attack.setValueAtTime(0.003, now);
    compressor.release.setValueAtTime(0.12, now);
    source.connect(gain);
    gain.connect(compressor);
    compressor.connect(context.destination);
    return playLocalChime(context, kind, [{ node: source, startAt: now + 0.03 }], [source, gain, compressor], buffer.duration);
  }, [playLocalChime, stopLocalChimes]);

  const previewSound = useCallback(async (sound: ChimeSound, isCurrent: () => boolean): Promise<boolean> => {
    const objectUrl = 'blob' in sound ? URL.createObjectURL(sound.blob) : '';
    const source = objectUrl || ('src' in sound ? sound.src : '');
    if (!source) return false;
    let context = audioContextRef.current;
    if (!context || context.state === 'closed') {
      const AudioContextClass = window.AudioContext
        ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioContextClass) {
        try {
          context = new AudioContextClass();
          audioContextRef.current = context;
        } catch {
          context = null;
        }
      }
    }
    if (context && context.state !== 'running') await resumeChimeOutput(context, true);
    if (!isCurrent()) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      return false;
    }
    stopLocalChimes('preview');
    const player = new Audio(source);
    const nodes: AudioNode[] = [];
    player.volume = 1;
    if (context?.state === 'running') {
      let sourceNode: MediaElementAudioSourceNode | null = null;
      try {
        sourceNode = context.createMediaElementSource(player);
        const gain = context.createGain();
        const compressor = context.createDynamicsCompressor();
        const now = context.currentTime;
        gain.gain.setValueAtTime(gainForBuiltInChime(sound.id), now);
        compressor.threshold.setValueAtTime(-1, now);
        compressor.knee.setValueAtTime(0, now);
        compressor.ratio.setValueAtTime(12, now);
        compressor.attack.setValueAtTime(0.003, now);
        compressor.release.setValueAtTime(0.12, now);
        sourceNode.connect(gain);
        gain.connect(compressor);
        compressor.connect(context.destination);
        nodes.push(sourceNode, gain, compressor);
      } catch {
        // Keep the original audio audible if this browser cannot build the graph.
        try {
          if (sourceNode) {
            sourceNode.connect(context.destination);
            nodes.push(sourceNode);
          }
        } catch {
          // The source node may not have been created.
        }
      }
    }
    const cleanup = () => {
      if (!activeLocalChimesRef.current.has(cleanup)) return;
      player.pause();
      player.removeAttribute('src');
      nodes.forEach((node) => node.disconnect());
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (nodes.length) context?.removeEventListener('statechange', checkOutput);
      removeLocalChime(cleanup);
    };
    const checkOutput = () => {
      if (context?.state !== 'running') cleanup();
    };
    activeLocalChimesRef.current.set(cleanup, 'preview');
    if (nodes.length) context?.addEventListener('statechange', checkOutput);
    player.addEventListener('ended', cleanup, { once: true });
    player.addEventListener('pause', cleanup, { once: true });
    player.addEventListener('error', () => {
      if (!activeLocalChimesRef.current.has(cleanup)) return;
      cleanup();
      if (isCurrent()) showToast('この音源を再生できませんでした。', 'error');
    }, { once: true });
    try {
      await player.play();
      return isCurrent();
    } catch {
      cleanup();
      if (isCurrent()) showToast('試聴するには、先に「チャイムを有効にする」を押してください。', 'warning');
      return false;
    }
  }, [removeLocalChime, resumeChimeOutput, showToast, stopLocalChimes]);

  const previewChime = async (sound?: ChimeSound) => {
    if ([...activeLocalChimesRef.current.values()].includes('scheduled')) {
      showToast('チャイムの再生が終わってから試聴してください。', 'warning');
      return;
    }
    previewRef.current?.cancel?.();
    stopLocalChimes('preview');
    const preview: { cancel?: () => void } = {};
    previewRef.current = preview;
    const isCurrent = () => previewRef.current === preview;
    if (!speaker.active || !speaker.devices.some(device => device.connected)) {
      if (sound) await previewSound(sound, isCurrent);
      else await previewStandardChime(isCurrent);
      return;
    }
    if (speaker.publicAssetsOnly && sound && 'blob' in sound) {
      if (await previewSound(sound, isCurrent)) showToast('追加音源をこの端末で試聴しています。');
      return;
    }

    const hostOnlyMessage = '子機に送信できなかったため、親機で試聴します。';
    const localFallback = async () => {
      if (!isCurrent()) return;
      const played = sound ? await previewSound(sound, isCurrent) : await previewStandardChime(isCurrent);
      if (played && isCurrent()) showToast(hostOnlyMessage, 'warning');
    };
    try {
      requestPlaybackAudioSession();
      const AudioContextClass = window.AudioContext
        ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextClass) throw new Error('このブラウザーはWeb Audioに対応していません');
      if (!audioContextRef.current || audioContextRef.current.state === 'closed') audioContextRef.current = new AudioContextClass();
      const context = audioContextRef.current;
      // Activate the local audio clock before awaiting preparation or transfer.
      await resumeChimeOutput(context, true);
      if (context.state !== 'running' || !isCurrent()) {
        await localFallback();
        return;
      }
      showToast('親機と子機で試聴する音源を準備しています。');
      const localSound = sound && 'blob' in sound ? sound : null;
      const assetDelivery = async () => {
        if (!localSound) return undefined;
        const assetId = await ensureUploadedAsset(localSound);
        if (!speaker.keyId) throw new Error('子機用の音源を準備できませんでした。');
        await speaker.waitForChimeAssetDelivery(assetId);
        return assetId;
      };
      let deliveryDeadline: number | undefined;
      const delivery = Promise.race([
        assetDelivery(),
        new Promise<null>((resolve) => { deliveryDeadline = window.setTimeout(() => resolve(null), 8000); }),
      ]).catch(() => null).finally(() => window.clearTimeout(deliveryDeadline));
      const [buffer, assetId] = await Promise.all([
        sound ? loadSoundBuffer(sound, context) : createGeneratedStandardChime(context),
        delivery,
      ]);
      if (!isCurrent()) return;
      const offsetMs = speakerClockRef.current?.offsetMs;
      if (assetId === null || offsetMs === undefined) {
        if (context.state !== 'running') {
          await localFallback();
          return;
        }
        const played = await startSoundBuffer(context, buffer, sound?.id ?? '', 'preview');
        if (played && isCurrent()) showToast(hostOnlyMessage, 'warning');
        return;
      }

      const targetClientTimeMs = performance.now() + (sound ? 2500 : 1500);
      const eventId = `preview:${createId()}`;
      const event: ChimeEvent = {
        eventId,
        scheduleId: eventId,
        revision: 1,
        soundId: sound?.id ?? 'standard-generated',
        soundType: localSound ? 'encrypted' : sound ? 'built-in' : 'generated',
        startAtServerMs: targetClientTimeMs + offsetMs,
        durationSec: Math.min(120, buffer.duration),
        gain: sound ? gainForBuiltInChime(sound.id) : 1,
        ...(assetId ? { assetId, keyId: speaker.keyId } : {}),
      };
      const scheduled = scheduleBufferAtPerformance(context, buffer, targetClientTimeMs, event.gain);
      if (!scheduled) {
        await localFallback();
        return;
      }
      // The host's preview remains playable if it cannot reach the children.
      let sent = false;
      try { sent = speaker.publishChimeEvent(event); } catch { /* Continue with the parent preview. */ }
      let outputRecoveryTimer: number | undefined;
      const finish = () => {
        window.clearTimeout(outputRecoveryTimer);
        context.removeEventListener('statechange', checkOutput);
        if (isCurrent()) previewRef.current = null;
      };
      const checkOutput = () => {
        if (context.state === 'running') {
          window.clearTimeout(outputRecoveryTimer);
          outputRecoveryTimer = undefined;
        } else if (context.state === 'closed' || !scheduled.hasStarted?.()) {
          preview.cancel?.();
        } else if (outputRecoveryTimer === undefined) {
          outputRecoveryTimer = window.setTimeout(() => preview.cancel?.(), CHIME_OUTPUT_RECOVERY_MS);
          if (document.visibilityState === 'visible') void resumeChimeOutput(context);
        }
      };
      preview.cancel = () => {
        scheduled.cancel();
        speaker.publishChimeCancel(eventId, 2);
        finish();
      };
      context.addEventListener('statechange', checkOutput);
      scheduled.onEnded?.(finish);
      showToast(sent ? '親機と接続中の子機で試聴します。' : '子機への送信を確認できませんでした。親機で試聴します。', sent ? 'info' : 'warning');
    } catch {
      await localFallback();
    }
  };

  useEffect(() => {
    if (!audioReady) return;
    let active = true;
    let nextResumeAttempt = 0;
    let resumeAttempts = 0;
    const attempted = new Map<string, { occurrenceMs: number; revision: string; count: number; retryAfter: number }>();
    const retries = new Set<number>();
    const preloaded = new Map<string, number>();
    const checkSchedules = () => {
      if (!active || !audioReadyRef.current) return;
      const current = new Date();
      const currentMs = current.getTime();
      const revision = settingsRevisionRef.current;
      if (revision === null) return;
      const context = audioContextRef.current;
      if (context?.state === 'running') {
        resumeAttempts = 0;
        nextResumeAttempt = 0;
      }
      const enabledSchedules = schedulesRef.current.filter((schedule) => schedule.enabled);
      for (const [id, attempt] of attempted) {
        if (attempt.occurrenceMs > currentMs || attempt.occurrenceMs + CHIME_START_WINDOW_MS <= currentMs) attempted.delete(id);
      }

      for (const schedule of enabledSchedules) {
        const date = occurrenceOnDate(schedule, current);
        const occurrenceMs = date.getTime();
        const dueIn = occurrenceMs - currentMs;
        if (occurrenceMs < audioArmedAtRef.current || dueIn > 15_000 || dueIn <= -CHIME_START_WINDOW_MS) continue;
        const sound = resolveSound(schedule.soundId, soundsRef.current);
        if (dueIn > 0) {
          if (sound && context?.state === 'running' && preloaded.get(schedule.id) !== occurrenceMs) {
            preloaded.set(schedule.id, occurrenceMs);
            void loadSoundBuffer(sound, context).catch(() => {});
          }
          continue;
        }
        const isReserved = () => {
          const scheduleVersion = scheduleVersionRef.current.get(schedule.id)?.revision;
          return speaker.active && reservedChimesRef.current.get(schedule.id) === `${schedule.id}:${occurrenceMs}:${scheduleVersion}`;
        };
        if (isReserved()) continue;
        const previous = attempted.get(schedule.id);
        const previousAttempt = previous?.occurrenceMs === occurrenceMs && previous.revision === revision ? previous : undefined;
        if (previousAttempt && previousAttempt.retryAfter > performance.now()) continue;
        if (!context || context.state !== 'running') {
          const retryNow = performance.now();
          if (context && context.state !== 'closed' && resumeAttempts < MAX_CHIME_ATTEMPTS
            && retryNow >= nextResumeAttempt && document.visibilityState === 'visible') {
            nextResumeAttempt = retryNow + 3000 * 2 ** resumeAttempts;
            resumeAttempts += 1;
            void resumeChimeOutput(context).then(checkSchedules);
          }
          continue;
        }
        const attempt = { occurrenceMs, revision, count: (previousAttempt?.count ?? 0) + 1, retryAfter: Infinity };
        attempted.set(schedule.id, attempt);
        const stillDue = () => {
          const age = Date.now() - occurrenceMs;
          return active && audioReadyRef.current && occurrenceMs >= audioArmedAtRef.current
            && age >= 0 && age < CHIME_START_WINDOW_MS
            && settingsRevisionRef.current === revision && attempted.get(schedule.id) === attempt;
        };
        const time = displayTime(date);
        const deferRetry = () => {
          const delay = 200 * 2 ** (attempt.count - 1);
          if (attempt.count >= MAX_CHIME_ATTEMPTS || !stillDue()
            || Date.now() + delay >= occurrenceMs + CHIME_START_WINDOW_MS) return false;
          const timer = window.setTimeout(() => {
            retries.delete(timer);
            if (!stillDue()) return;
            attempt.retryAfter = 0;
            checkSchedules();
          }, delay);
          retries.add(timer);
          return true;
        };
        void (async () => {
          try {
            const buffer = sound ? await loadSoundBuffer(sound, context) : null;
            if (!stillDue() || isReserved()) {
              if (attempted.get(schedule.id) === attempt) attempted.delete(schedule.id);
              return;
            }
            const result = await startChimeOnce(schedule, occurrenceKey(schedule, date), revision,
              occurrenceMs + CHIME_RESERVATION_MS, () => {
                if (!stillDue() || isReserved() || context.state !== 'running') return false;
                previewRef.current?.cancel?.();
                previewRef.current = null;
                return buffer ? startSoundBuffer(context, buffer, schedule.soundId, 'scheduled')
                  : startStandardChime(context, 'scheduled');
              });
            if (result === 'started' && active) showToast(`${schedule.label ? `${schedule.label} · ` : ''}${time} のチャイムを再生しています。`);
            if (result === 'deferred' || result === 'settings-changed') deferRetry();
            if (result === 'settings-changed') void refreshSettings();
          } catch (error) {
            if (stillDue()) {
              if (!deferRetry()) showToast(errorMessage(error, `${time} のチャイムを再生できませんでした。`), 'error');
            }
          }
        })();
      }
    };

    // Re-opening a suspended page must not use the normal timer jitter allowance
    // to start a chime whose scheduled instant passed while the page was away.
    const onReturn = () => {
      if (document.visibilityState !== 'visible') return;
      audioArmedAtRef.current = Date.now();
      checkSchedules();
    };
    const intervalId = window.setInterval(checkSchedules, 1000);
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('pageshow', onReturn);
    window.addEventListener('focus', checkSchedules);
    checkSchedules();
    return () => {
      active = false;
      window.clearInterval(intervalId);
      retries.forEach(timer => window.clearTimeout(timer));
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('pageshow', onReturn);
      window.removeEventListener('focus', checkSchedules);
    };
  }, [audioReady, loadSoundBuffer, refreshSettings, resumeChimeOutput, showToast, speaker.active, startSoundBuffer, startStandardChime]);

  useEffect(() => {
    if (!audioReady || !speaker.active || !speaker.clock?.ready) return;
    let active = true;
    const nowDate = new Date();
    const offsetMs = speakerClockRef.current?.offsetMs;
    if (offsetMs == null) return;
    for (const schedule of schedules) {
      if (!schedule.enabled) continue;
      const target = occurrenceFor(schedule, nowDate);
      const leadMs = target.getTime() - nowDate.getTime();
      if (leadMs > 5 * 60_000 || leadMs < SYNC_CHIME_MIN_LEAD_MS) continue;
      const sound = resolveSound(schedule.soundId, sounds);
      const localSound = sound && 'blob' in sound ? sound : null;
      const childSound = localSound && speaker.publicAssetsOnly ? null : sound;
      const childAsset = localSound && !speaker.publicAssetsOnly ? localSound : null;
      const version = scheduleVersionRef.current.get(schedule.id)?.revision ?? 1;
      const eventId = `${schedule.id}:${target.getTime()}:${version}`;
      if (announcedChimeIdsRef.current.has(eventId)) continue;

      const announce = (assetId?: string) => {
        const remainingMs = target.getTime() - Date.now();
        if (!active || remainingMs > 60_000 || remainingMs < SYNC_CHIME_MIN_LEAD_MS || announcedChimeIdsRef.current.has(eventId)) return;
        if (childAsset && (!assetId || !speaker.keyId)) return;
        const event: ChimeEvent = {
          eventId,
          scheduleId: schedule.id,
          revision: version,
          soundId: childSound?.id ?? 'standard-generated',
          soundType: childAsset ? 'encrypted' : childSound ? 'built-in' : 'generated',
          startAtServerMs: performance.now() + offsetMs + remainingMs,
          durationSec: childAsset ? 30 : childSound ? 3 : 1.08,
          gain: childSound ? gainForBuiltInChime(childSound.id) : 1,
          ...(childAsset ? { assetId, keyId: speaker.keyId } : {}),
        };
        if (!speaker.publishChimeEvent(event)) return;
        announcedChimeIdsRef.current.add(eventId);
        if (announcedChimeIdsRef.current.size > 512) {
          const oldest = announcedChimeIdsRef.current.values().next().value as string | undefined;
          if (oldest) announcedChimeIdsRef.current.delete(oldest);
        }
        // The host scheduler resolves its own library sound from the schedule.
        // Children on a built-in-only relay receive the standard chime instead.
        chimeSchedulerRef.current?.receive(event);
      };

      if (childAsset) {
        void ensureUploadedAsset(childAsset).then((assetId) => announce(assetId)).catch((caught: unknown) => {
          const lastNotice = assetUploadFailureAtRef.current.get(childAsset.id) ?? 0;
          if (Date.now() - lastNotice < 60_000) return;
          assetUploadFailureAtRef.current.set(childAsset.id, Date.now());
          showToast(`子機用の「${childAsset.name}」を準備できませんでした: ${errorMessage(caught, '暗号化音源を転送できません')}`, 'error');
        });
      } else if (leadMs <= 60_000) {
        announce();
      }
    }
    return () => { active = false; };
  }, [audioReady, ensureUploadedAsset, now, schedules, showToast, sounds, speaker.active, speaker.clock?.ready, speaker.keyId, speaker.publicAssetsOnly, speaker.publishChimeEvent, speaker.sessionId]);
  const updateSchedule = useCallback(async (id: string, changes: Partial<ChimeSchedule>) => {
    try {
      await patchSchedule(id, changes);
      await settingsChanged();
      return null;
    } catch (error) {
      return errorMessage(error, '設定を保存できませんでした。');
    }
  }, [settingsChanged]);

  const createScheduleDraft = useCallback((): ChimeSchedule | null => {
    const nextHour = new Date();
    nextHour.setMinutes(0, 0, 0);
    nextHour.setHours(nextHour.getHours() + 1);
    let time = '';
    const firstMinute = nextHour.getHours() * 60 + nextHour.getMinutes();
    for (let offset = 0; offset < 24 * 60; offset += 1) {
      const minuteOfDay = (firstMinute + offset) % (24 * 60);
      const candidate = `${pad(Math.floor(minuteOfDay / 60))}:${pad(minuteOfDay % 60)}`;
      if (!schedulesRef.current.some((item) => item.time === candidate)) {
        time = candidate;
        break;
      }
    }
    if (!time) {
      showToast('すべての時刻が登録されています。不要な時刻を削除してから追加してください。', 'warning');
      return null;
    }
    return {
      id: createId(),
      time,
      enabled: true,
      soundId: soundsRef.current[0]?.id ?? '',
      label: '',
    };
  }, [showToast]);

  const addSchedule = useCallback(async (schedule: ChimeSchedule) => {
    try {
      await putSchedule(schedule);
      await settingsChanged();
      showToast('時刻を追加しました。', 'success');
      return null;
    } catch (error) {
      return errorMessage(error, '設定を保存できませんでした。');
    }
  }, [settingsChanged, showToast]);

  const removeSchedule = useCallback(async (id: string) => {
    try {
      await deleteSchedule(id);
      await settingsChanged();
      showToast('チャイム設定を削除しました。', 'success');
    } catch (error) {
      showToast(errorMessage(error, '設定を削除できませんでした。'), 'error');
    }
  }, [settingsChanged, showToast]);

  const addSoundFiles = useCallback(async (files: File[]) => {
    if (!files.length) return;
    const audioFiles = files.filter((file) => file.type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|opus|flac|aiff|aif)$/i.test(file.name));
    let added = 0;
    let failure: unknown;
    let sizeLimitExceeded = false;
    let decoder: OfflineAudioContext | undefined;
    for (const file of audioFiles) {
      const sound: LibrarySound = { id: createId(), name: file.name, blob: file, addedAt: Date.now() };
      if (file.size > MAX_CUSTOM_AUDIO_BYTES) {
        sizeLimitExceeded = true;
        continue;
      }
      try {
        decoder ??= new OfflineAudioContext(1, 1, 44100);
        await validateSound(sound.name, file, decoder);
      } catch (error) {
        failure = error;
        continue;
      }
      try {
        if (!(await putSound(sound))) {
          sizeLimitExceeded = true;
          continue;
        }
        added += 1;
      } catch (error) {
        failure = error;
        break;
      }
    }
    if (added) await settingsChanged();
    if (added && failure && sizeLimitExceeded) showToast(`${added}件を追加しました。上限${MAX_CUSTOM_AUDIO_KILOBYTES.toLocaleString('ja-JP')} KBを超える音源は追加せず、残りは保存できませんでした。`, 'warning');
    else if (added && failure) showToast(`${added}件を追加しました。残りは保存できませんでした。`, 'warning');
    else if (added && sizeLimitExceeded) showToast(`${added}件を追加しました。上限${MAX_CUSTOM_AUDIO_KILOBYTES.toLocaleString('ja-JP')} KBを超える音源は追加しませんでした。`, 'warning');
    else if (added) showToast(`${added}件の音源をライブラリに追加しました。`, 'success');
    else if (sizeLimitExceeded) showToast(`音源ライブラリの上限${MAX_CUSTOM_AUDIO_KILOBYTES.toLocaleString('ja-JP')} KBを超えるため追加できません。音源を削除して空きを作ってください。`, 'warning');
    else if (!audioFiles.length) showToast('音声ファイルを選択してください。', 'warning');
    else showToast(errorMessage(failure, '音源を保存できませんでした。'), 'error');
  }, [settingsChanged, showToast]);

  const removeSound = useCallback(async (sound: LibrarySound) => {
    const uses = schedulesRef.current.filter((item) => item.soundId === sound.id).length;
    const warning = uses
      ? `この音源は${uses}件の時刻に設定されています。削除すると、その時刻の音源設定も外れます。削除しますか？`
      : `「${sound.name}」をライブラリから削除しますか？`;
    if (!window.confirm(warning)) return;
    try {
      await deleteSoundAndUnassign(sound.id);
      await settingsChanged();
      showToast('音源をライブラリから削除しました。', 'success');
    } catch (error) {
      showToast(errorMessage(error, '音源を削除できませんでした。'), 'error');
    }
  }, [settingsChanged, showToast]);

  const exportSettings = useCallback(async () => {
    try {
      const stored = await loadSettings();
      if (stored.needsAudioMigration) throw new Error('以前の音源を読み込めなかったため、書き出しを中止しました。');
      const backup: SettingsBackup = {
        format: 'chime-clock-settings',
        version: 1,
        exportedAt: new Date().toISOString(),
        schedules: stored.schedules.map((schedule) => ({
          id: schedule.id,
          interval: schedule.interval,
          time: schedule.time,
          enabled: Boolean(schedule.enabled),
          soundId: schedule.soundId || '',
          label: typeof schedule.label === 'string' ? schedule.label : '',
        })),
        sounds: await Promise.all(stored.sounds.map(async (sound) => ({
          id: sound.id,
          name: sound.name,
          type: sound.blob.type || 'application/octet-stream',
          addedAt: sound.addedAt || Date.now(),
          data: await blobToBase64(sound.blob),
        }))),
      };
      const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `chime-clock-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('スケジュールと音源をJSONに書き出しました。', 'success');
    } catch (error) {
      showToast(errorMessage(error, 'JSONを書き出せませんでした。'), 'error');
    }
  }, [showToast]);

  const importSettings = useCallback(async (file: File) => {
    try {
      const backup = JSON.parse(await file.text()) as Partial<SettingsBackup>;
      if (backup.format !== 'chime-clock-settings' || backup.version !== 1 || !Array.isArray(backup.schedules) || !Array.isArray(backup.sounds)) {
        throw new Error('音楽チャイムのJSONファイルではありません。');
      }
      const importedSounds = backup.sounds.map((item) => {
        if (!item || typeof item.id !== 'string' || !item.id.trim()
          || typeof item.name !== 'string' || !item.name.trim() || typeof item.data !== 'string') {
          throw new Error('音源データの形式が正しくありません。');
        }
        if (BUILT_IN_SOUNDS.some((sound) => sound.id === item.id)) {
          throw new Error('内蔵音源と重複するIDが含まれています。');
        }
        return {
          id: item.id,
          name: item.name,
          blob: base64ToBlob(item.data, item.type),
          addedAt: Number(item.addedAt) || Date.now(),
        } satisfies LibrarySound;
      });
      const importedSoundIds = new Set(importedSounds.map((sound) => sound.id));
      if (importedSoundIds.size !== importedSounds.length) {
        throw new Error('音源IDが重複しています。JSONを確認してください。');
      }
      const importedSchedules = backup.schedules.map((item) => {
        if (!item || typeof item.id !== 'string' || !item.id.trim()
          || typeof item.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(item.time)
          || typeof item.enabled !== 'boolean') {
          throw new Error('スケジュールの形式が正しくありません。');
        }
        if (item.soundId != null && typeof item.soundId !== 'string') {
          throw new Error('音源IDの形式が正しくありません。');
        }
        if (item.soundId && !importedSoundIds.has(item.soundId) && !BUILT_IN_SOUNDS.some((sound) => sound.id === item.soundId)) {
          throw new Error('スケジュールに対応する音源がJSON内にありません。');
        }
        if (item.label != null && typeof item.label !== 'string') throw new Error('表示ラベルの形式が正しくありません。');
        return {
          id: item.id,
          interval: parseInterval(item.interval),
          time: item.time,
          enabled: item.enabled,
          soundId: item.soundId || '',
          label: typeof item.label === 'string' ? item.label.slice(0, 48) : '',
        } satisfies ChimeSchedule;
      });
      if (new Set(importedSchedules.map((schedule) => schedule.id)).size !== importedSchedules.length) {
        throw new Error('スケジュールIDが重複しています。JSONを確認してください。');
      }
      if (new Set(importedSchedules.map((schedule) => schedule.time)).size !== importedSchedules.length) {
        throw new Error('同じ時刻のスケジュールが複数あります。時刻を分けてから再度お試しください。');
      }
      if (importedSounds.length) {
        const decoder = new OfflineAudioContext(1, 1, 44100);
        for (const sound of importedSounds) await validateSound(sound.name, sound.blob, decoder);
      }
      if (!window.confirm('現在のスケジュールと音源ライブラリを、JSONの内容に置き換えます。よろしいですか？')) return;
      await replaceAllSettings(importedSchedules, importedSounds);
      await settingsChanged();
      showToast('スケジュールと音源を読み込みました。', 'success');
    } catch (error) {
      showToast(errorMessage(error, 'JSONを読み込めませんでした。'), 'error');
    }
  }, [settingsChanged, showToast]);

  const enableAudio = useCallback(async () => {
    const version = ++audioToggleVersion.current;
    const wasReady = audioReadyRef.current;
    if (audioEnabling.current || (wasReady && audioContextRef.current?.state === 'running')) {
      audioEnabling.current = false;
      previewRef.current?.cancel?.();
      previewRef.current = null;
      audioReadyRef.current = false;
      pausedAtRef.current = Date.now();
      audioArmedAtRef.current = Infinity;
      setAudioReady(false);
      stopLocalChimes();
      if (!keepPlaybackAwake) void releaseWakeLock();
      showToast('チャイムを一時停止しました。', 'success');
      return;
    }

    if (settingsRevisionRef.current === null) {
      void refreshSettings();
      showToast('チャイム設定を読み込んでから、もう一度タップしてください。', 'warning');
      return;
    }
    requestPlaybackAudioSession();
    const enabledAt = Date.now();
    audioEnabling.current = true;
    try {
      const AudioContextClass = window.AudioContext
        ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextClass) throw new Error('このブラウザーはWeb Audioに対応していません');
      if (audioContextRef.current?.state === 'closed') audioContextRef.current = null;
      if (!audioContextRef.current) audioContextRef.current = new AudioContextClass();
      // Call resume directly from the click handler before requesting a wake lock;
      // Safari may consume transient user activation for either asynchronous API.
      const context = audioContextRef.current;
      if (context.state !== 'running') await resumeChimeOutput(context, true);
      if (version !== audioToggleVersion.current) return;
      if (context.state !== 'running') throw new Error(`AudioContext state: ${context.state}`);
      audioEnabling.current = false;
      audioReadyRef.current = true;
      // Even a same-tick restart must not requeue the occurrence just cancelled.
      audioArmedAtRef.current = pausedAtRef.current === enabledAt ? enabledAt + 1 : enabledAt;
      pausedAtRef.current = null;
      setHasEnabledAudio(true);
      setEnabledChimeContext(context);
      setChimeOutputInterrupted(false);
      setAudioReady(true);
      const wakeLockRequest = requestWakeLock(true);
      const screenRemainsAwake = await wakeLockRequest;
      if (version !== audioToggleVersion.current) return;
      showToast(screenRemainsAwake
        ? 'チャイムと画面保持を有効にしました。'
        : 'チャイムは有効です。画面保持は使えません。', screenRemainsAwake ? 'success' : 'warning');
    } catch (caught) {
      if (version !== audioToggleVersion.current) return;
      audioEnabling.current = false;
      if (!audioReadyRef.current && !keepPlaybackAwake) void releaseWakeLock();
      const detail = caught instanceof Error ? caught.message : '';
      showToast(detail
        ? `音声を有効にできませんでした（${detail}）。もう一度タップしてください。`
        : '音声を有効にできませんでした。もう一度タップしてください。', 'error');
    }
  }, [audioReady, keepPlaybackAwake, refreshSettings, releaseWakeLock, requestWakeLock, resumeChimeOutput, showToast, stopLocalChimes]);

  const toggleFullscreen = useCallback(async () => {
    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch {
        setPresentationMode(false);
      }
      return;
    }
    if (presentationMode) {
      setPresentationMode(false);
      return;
    }
    const usePresentationFallback = () => {
      setPresentationMode(true);
      showToast('このブラウザーでは全画面表示を使えないため、時計を拡大表示しました。もう一度押すと元に戻ります。', 'warning');
    };
    try {
      const app = appRef.current;
      if (!app?.requestFullscreen) throw new Error('fullscreen unavailable');
      await app.requestFullscreen();
      if (!document.fullscreenElement) usePresentationFallback();
    } catch {
      usePresentationFallback();
    }
  }, [presentationMode, showToast]);

  useEffect(() => {
    const updateFullscreen = () => {
      const fullscreen = Boolean(document.fullscreenElement);
      setIsFullscreen(fullscreen);
    };
    document.addEventListener('fullscreenchange', updateFullscreen);
    return () => document.removeEventListener('fullscreenchange', updateFullscreen);
  }, []);

  const next = useMemo(() => getNextChime(schedules, now), [schedules, now]);
  const previous = countdownMode && next ? getPreviousChime(schedules, now) : null;
  const remainingRatio = next && previous
    ? (next.date.getTime() - now.getTime()) / (next.date.getTime() - previous.date.getTime())
    : null;
  const dateLabel = useMemo(() => new Intl.DateTimeFormat('ja-JP', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'long',
  }).format(now), [now]);
  let timeLabel = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  let secondsLabel = pad(now.getSeconds());
  let modeHint = 'クリックで次のチャイムまで';
  let timeAriaLabel = '現在時刻を表示中。クリックで次のチャイムまで切り替えます';
  if (countdownMode) {
    if (next) {
      const remaining = Math.max(0, Math.ceil((next.date.getTime() - now.getTime()) / 1000));
      const minutesAndSeconds = `${pad(Math.floor((remaining % 3600) / 60))}:${pad(remaining % 60)}`;
      timeLabel = remaining >= 3600
        ? `${pad(Math.floor(remaining / 3600))}:${minutesAndSeconds}`
        : minutesAndSeconds;
      secondsLabel = '';
      modeHint = '次のチャイムまで · クリックで現在時刻';
      timeAriaLabel = '次のチャイムまでの残り時間を表示中。クリックで現在時刻に戻します';
    } else {
      timeLabel = '--:--';
      secondsLabel = '';
      modeHint = '有効なスケジュールがありません · クリックで現在時刻';
      timeAriaLabel = '有効なスケジュールがありません。クリックで現在時刻に戻します';
    }
  }

  let nextTitle = '—';
  let nextLabel = '';
  let showNextLabel = false;
  let nextActionLabel = schedules.length ? '設定を見直す' : '時刻と音源を設定';
  if (next) {
    const sameDay = next.date.toDateString() === now.toDateString();
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    const isTomorrow = next.date.toDateString() === tomorrow.toDateString();
    const day = sameDay ? '今日' : isTomorrow ? '明日' : new Intl.DateTimeFormat('ja-JP', { weekday: 'short' }).format(next.date);
    nextTitle = `${day} ${displayTime(next.date)}`;
    nextLabel = next.schedule.label.trim();
    showNextLabel = Boolean(nextLabel);
    nextActionLabel = '';
  }

  const handleSecretTap = () => {
    const timestamp = performance.now();
    const taps = [...secretTapRef.current.filter((tap) => timestamp - tap <= 4000), timestamp];
    secretTapRef.current = taps;
    if (taps.length < 5) return;
    secretTapRef.current = [];
    setSpeakerSettingsVisible(true);
    dismissToast();
    setSettingsOpen('speaker');
    if (!speaker.active) {
      try {
        if (localStorage.getItem(SPEAKER_SYNC_UNLOCKED_KEY) === '1') {
          setRestoreSavedSpeaker(true);
          sessionStorage.setItem(SPEAKER_SYNC_UNLOCKED_KEY, '1');
        }
      } catch { /* saved pairing is unavailable */ }
    }
  };

  const enableSpeakerSync = async () => {
    if (import.meta.env.MODE !== 'server' || speaker.active || speakerTransitionRef.current) return;
    speakerTransitionRef.current = true;
    try {
      await speaker.enable();
      try { localStorage.setItem(SPEAKER_SYNC_UNLOCKED_KEY, '1'); } catch { /* pairing still works for this page */ }
      try { sessionStorage.setItem(SPEAKER_SYNC_UNLOCKED_KEY, '1'); } catch { /* reloading may require reconnection */ }
      showToast('スピーカー連携を有効にしました。', 'success');
    } catch (error) {
      showToast(errorMessage(error, 'スピーカー連携を有効にできませんでした。'), 'error');
    } finally {
      speakerTransitionRef.current = false;
    }
  };

  const disableSpeakerSync = async (): Promise<boolean> => {
    if (speakerTransitionRef.current) return false;
    speakerTransitionRef.current = true;
    try {
      await speaker.disable();
      setRestoreSavedSpeaker(false);
      try { localStorage.removeItem(SPEAKER_SYNC_UNLOCKED_KEY); } catch { /* ignore unavailable storage */ }
      try { sessionStorage.removeItem(SPEAKER_SYNC_UNLOCKED_KEY); } catch { /* ignore unavailable storage */ }
      showToast('スピーカー連携を無効にしました。', 'success');
      return true;
    } catch (error) {
      showToast(errorMessage(error, 'サーバーへセッション終了を通知できませんでした。接続を確認してください。'), 'error');
      return false;
    } finally {
      speakerTransitionRef.current = false;
    }
  };

  const hideSpeakerFeature = async () => {
    if (!(await disableSpeakerSync())) return;
    setSpeakerSettingsVisible(false);
  };

  const disconnectSpeakerDevice = async (deviceId: string) => {
    try { await speaker.disconnectDevice(deviceId); }
    catch (error) { showToast(errorMessage(error, '子機を切断できませんでした。'), 'error'); }
  };

  return (
    <>
      <div ref={appRef} style={theme(slot?.interval)} className={`app interval-theme${isIPadHomeApp ? ' ipad-home-app' : isIPadDevice ? ' ipad-browser' : ''}${presentationMode || isFullscreen ? ' presentation-mode' : ''}`}>
        <ClockPanel
          notice={!settingsOpen && <Notice value={toast} dismiss={dismissToast} />}
          dateLabel={dateLabel}
          timeLabel={timeLabel}
          secondsLabel={secondsLabel}
          remainingRatio={remainingRatio}
          countdownMode={countdownMode}
          currentLabel={previous?.schedule.label.trim() ?? ''}
          modeHint={modeHint}
          timeAriaLabel={timeAriaLabel}
          nextTitle={nextTitle}
          nextLabel={nextLabel}
          showNextLabel={showNextLabel}
          showNextAction={!next}
          nextActionLabel={nextActionLabel}
          audioReady={audioReady}
          audioNeedsResume={audioReady && chimeOutputInterrupted}
          hasEnabledAudio={hasEnabledAudio}
          online={online}
          speakerVisible={speakerSettingsVisible && import.meta.env.MODE === 'server'}
          onToggleCountdown={() => setCountdownMode((value) => !value)}
          onOpenSettings={() => { dismissToast(); setSettingsOpen('schedule'); }}
          onSecretTap={handleSecretTap}
          onToggleAudio={() => void enableAudio()}
          onToggleFullscreen={() => void toggleFullscreen()}
          fullscreenActive={isFullscreen || presentationMode}
          fullscreenFallback={presentationMode && !isFullscreen}
          showFullscreenButton={!isIPadHomeApp}
        />
        <ScheduleDialog
          open={settingsOpen !== false}
          notice={toast && <Notice value={toast} dismiss={dismissToast} />}
          focusSpeaker={settingsOpen === 'speaker'}
          schedules={schedules}
          sounds={sounds}
          loadError={loadError}
          settingsReady={settingsReady}
          onRetryLoad={() => void refreshSettings()}
          onClose={() => { dismissToast(); setSettingsOpen(false); }}
          createScheduleDraft={createScheduleDraft}
          onAddSchedule={addSchedule}
          onUpdateSchedule={updateSchedule}
          onDeleteSchedule={(id) => void removeSchedule(id)}
          onPreviewSound={(sound) => void previewChime(sound)}
          onPreviewStandardChime={() => void previewChime()}
          onDeleteSound={(sound) => void removeSound(sound)}
          onAddSoundFiles={(files) => void addSoundFiles(files)}
          onExport={() => void exportSettings()}
          onImport={(file) => void importSettings(file)}
          speakerSync={speakerSettingsVisible ? {
            active: speaker.active,
            status: speaker.status,
            inviteUrl: speaker.inviteUrl,
            inviteExpiresAt: speaker.inviteExpiresAt,
            devices: speaker.devices,
            connectionLog: speaker.connectionLog,
            error: speaker.error,
            persistentPairing: speaker.persistentPairing,
            serverAvailable: online ? speakerServerAvailable : false,
            serverMessage: online ? speakerServerMessage : 'オフライン中はスピーカー連携を利用できません。',
            online,
            relayEnabled: speakerRelayEnabled,
            publicAssetsOnly: speakerPublicAssetsOnly,
            onEnable: () => void enableSpeakerSync(),
            onDisable: () => void disableSpeakerSync(),
            onRetryConnection: speaker.retryConnection,
            onRefreshInvite: speaker.reissueInvite,
            onCalibrate: speaker.calibrate,
            onDisconnectDevice: (deviceId) => void disconnectSpeakerDevice(deviceId),
            onHideFeature: () => void hideSpeakerFeature(),
          } : null}
        />
      </div>
    </>
  );
}
