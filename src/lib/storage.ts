import type { ChimeSchedule, LibrarySound } from '../types';
import { BUILT_IN_SOUNDS, createId, MAX_CUSTOM_AUDIO_BYTES } from './sounds';

const DB_NAME = 'music-chime-oss';
const DB_VERSION = 3;
const SCHEDULE_STORE = 'schedules';
const SOUND_STORE = 'sounds';
const PREFERENCES_STORE = 'preferences';
const SETTINGS_REVISION_KEY = 'chime-settings-revision';
export const SETTINGS_CHANGED_EVENT = 'music-chime-settings-changed';

let databasePromise: Promise<IDBDatabase> | undefined;

export interface ChimeSettings {
  schedules: ChimeSchedule[];
  sounds: LibrarySound[];
  revision: string;
  needsAudioMigration: boolean;
}

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;

  // An unavailable IndexedDB implementation can throw before it returns a request.
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    let blockedTimer: number | undefined;
    let settled = false;

    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(SCHEDULE_STORE)) {
        request.result.createObjectStore(SCHEDULE_STORE, { keyPath: 'id' });
      }
      if (!request.result.objectStoreNames.contains(SOUND_STORE)) {
        request.result.createObjectStore(SOUND_STORE, { keyPath: 'id' });
      }
      if (!request.result.objectStoreNames.contains(PREFERENCES_STORE)) {
        request.result.createObjectStore(PREFERENCES_STORE, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => {
      if (blockedTimer !== undefined) window.clearTimeout(blockedTimer);
      const database = request.result;
      const clearConnection = () => { if (databasePromise === pending) databasePromise = undefined; };
      database.onversionchange = () => {
        database.close();
        clearConnection();
      };
      database.onclose = clearConnection;
      if (settled) {
        database.close();
        return;
      }
      settled = true;
      resolve(database);
    };
    request.onerror = () => {
      if (blockedTimer !== undefined) window.clearTimeout(blockedTimer);
      if (settled) return;
      settled = true;
      reject(request.error ?? new Error('データベースを開けませんでした'));
    };
    request.onblocked = () => {
      if (blockedTimer !== undefined || settled) return;
      blockedTimer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('設定データベースが別の画面で使用中です。ほかの音楽チャイム画面を閉じてください。'));
      }, 3000);
    };
  });

  databasePromise = pending;
  void pending.catch(() => {
    if (databasePromise === pending) databasePromise = undefined;
  });
  return pending;
}

function writeTransaction(
  storeNames: string | string[],
  action: (transaction: IDBTransaction) => void,
  errorMessage: string,
): Promise<void> {
  return openDatabase().then((db) => new Promise((resolve, reject) => {
    const transaction = db.transaction(storeNames, 'readwrite');
    try {
      action(transaction);
    } catch (error) {
      transaction.abort();
      reject(error);
      return;
    }
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error(errorMessage));
    transaction.onabort = () => reject(transaction.error ?? new Error(errorMessage));
  }));
}

type StoredSchedule = ChimeSchedule & { blob?: Blob; fileName?: string };

type StoredAudioBytes = Omit<LibrarySound, 'blob'> & { bytes: ArrayBuffer; mimeType: string; contentRevision?: string };
const soundVersions = new WeakMap<LibrarySound, string>();

async function storeAudioBytes({ blob, ...metadata }: LibrarySound): Promise<StoredAudioBytes> {
  return { ...metadata, bytes: await blob.arrayBuffer(), mimeType: blob.type, contentRevision: createId() };
}

export function reuseUnchangedSounds(sounds: LibrarySound[], previous: LibrarySound[]): LibrarySound[] {
  const previousById = new Map(previous.map((sound) => [sound.id, sound]));
  return sounds.map((sound) => {
    const existing = previousById.get(sound.id);
    const revision = soundVersions.get(sound);
    return existing && revision && revision === soundVersions.get(existing) ? existing : sound;
  });
}

function unpackSounds(records: (LibrarySound | StoredAudioBytes)[]): LibrarySound[] {
  return records.flatMap((record) => {
    if (record && 'blob' in record && record.blob instanceof Blob) return [record];
    if (!record || !('bytes' in record) || !(record.bytes instanceof ArrayBuffer)) return [];
    const { bytes, mimeType, contentRevision, ...metadata } = record;
    const sound = { ...metadata, blob: new Blob([bytes], { type: mimeType }) };
    if (contentRevision) soundVersions.set(sound, contentRevision);
    return [sound];
  });
}

function markChimeSettingsChanged(transaction: IDBTransaction): void {
  transaction.objectStore(PREFERENCES_STORE).put({ key: SETTINGS_REVISION_KEY, value: createId() });
}

function withAssignedSound(transaction: IDBTransaction, soundId: string, apply: () => void): void {
  if (!soundId || BUILT_IN_SOUNDS.some((sound) => sound.id === soundId)) {
    apply();
    return;
  }
  const request = transaction.objectStore(SOUND_STORE).getKey(soundId);
  request.onsuccess = () => { if (request.result !== undefined) apply(); };
}

export async function putSchedule(schedule: ChimeSchedule): Promise<void> {
  let errorMessage = '選択した音源が削除されました。音源を選び直してください。';
  await writeTransaction([SCHEDULE_STORE, SOUND_STORE, PREFERENCES_STORE], (tx) => {
    const store = tx.objectStore(SCHEDULE_STORE);
    const request = store.getAll();
    request.onsuccess = () => {
      if ((request.result as ChimeSchedule[]).some((row) => row.time === schedule.time)) {
        errorMessage = '同じ時刻がすでに登録されています。';
        return;
      }
      withAssignedSound(tx, schedule.soundId, () => {
        store.add(schedule);
        markChimeSettingsChanged(tx);
        errorMessage = '';
      });
    };
  }, '設定を保存できませんでした');
  if (errorMessage) throw new Error(errorMessage);
}

export async function patchSchedule(id: string, changes: Partial<ChimeSchedule>): Promise<void> {
  let errorMessage = '選択した音源が削除されました。音源を選び直してください。';
  await writeTransaction([SCHEDULE_STORE, SOUND_STORE, PREFERENCES_STORE], (tx) => {
    const store = tx.objectStore(SCHEDULE_STORE);
    const request = store.getAll();
    request.onsuccess = () => {
      const rows: ChimeSchedule[] = request.result;
      const current = rows.find((row) => row.id === id);
      if (!current || rows.some((row) => row.id !== id && row.time === (changes.time ?? current.time))) {
        errorMessage = '予定が削除されたか、同じ時刻がすでに登録されています。';
        return;
      }
      const updated = { ...current, ...changes, id };
      if (changes.interval) updated.interval = { ...current.interval, ...changes.interval };
      // Merge only edited fields against the latest row inside this transaction.

      withAssignedSound(tx, updated.soundId, () => {
        if (updated.time !== current.time) preserveLegacyPlayback(tx, current);
        store.put(updated);
        markChimeSettingsChanged(tx);
        errorMessage = '';
      });
    };
  }, '設定を保存できませんでした');
  if (errorMessage) throw new Error(errorMessage);
}

type ChimePlaybackBlocked = 'already-played' | 'settings-changed' | 'deferred';
type FiredChime = { occurrence: string; token: string; expiresAt?: number };

export interface ChimeOccurrenceReservation {
  complete(): Promise<void>;
  release(): Promise<void>;
}

const CHIME_HISTORY_LIMIT = 366;

function playedHistory(record?: { history?: FiredChime[]; occurrence?: string }): FiredChime[] {
  return record?.history ?? (record?.occurrence ? [{ occurrence: record.occurrence, token: '' }] : []);
}

function preserveLegacyPlayback(tx: IDBTransaction, schedule: ChimeSchedule): void {
  const preferences = tx.objectStore(PREFERENCES_STORE);
  const legacyKey = `daily-chime-fired-${schedule.id}`;
  const key = `daily-chime-slot-${schedule.time}`;
  const legacy = preferences.get(legacyKey);
  legacy.onsuccess = () => {
    const completed = playedHistory(legacy.result).filter((entry) => entry.expiresAt === undefined);
    try {
      const oldOccurrence = localStorage.getItem(legacyKey);
      if (oldOccurrence) completed.push({ occurrence: oldOccurrence, token: '' });
    } catch { /* IndexedDB history is still available. */ }
    const sameSlot = completed.filter((entry) => entry.occurrence.endsWith(`:${schedule.time}`));
    if (!sameSlot.length) return;
    const slot = preferences.get(key);
    slot.onsuccess = () => {
      const existing = playedHistory(slot.result);
      const history = new Map(existing.map((entry) => [entry.occurrence, entry]));
      for (const entry of sameSlot) {
        const prior = history.get(entry.occurrence);
        if (!prior || prior.expiresAt !== undefined) history.set(entry.occurrence, entry);
      }
      const recent = [...history.values()].sort((left, right) => left.occurrence.localeCompare(right.occurrence))
        .slice(-CHIME_HISTORY_LIMIT);
      preferences.put({
        key,
        occurrence: recent.at(-1)?.occurrence,
        history: recent,
      });
    };
  };
}

export async function reserveChimeOccurrence(
  schedule: ChimeSchedule,
  occurrence: string,
  revision: string,
  expiresAt?: number,
): Promise<ChimeOccurrenceReservation | ChimePlaybackBlocked> {
  const legacyKey = `daily-chime-fired-${schedule.id}`;
  // Replacing a schedule via import can give the same daily slot a new ID.
  // Mirror reservations under the old key for tabs still running an older build.
  const keys = [legacyKey, `daily-chime-slot-${schedule.time}`];
  const token = createId();
  const outcome: { value: ChimePlaybackBlocked | 'reserved' } = { value: 'settings-changed' };
  await writeTransaction([SCHEDULE_STORE, PREFERENCES_STORE], (tx) => {
    const preferences = tx.objectStore(PREFERENCES_STORE);
    const row = tx.objectStore(SCHEDULE_STORE).get(schedule.id);
    const settings = preferences.get(SETTINGS_REVISION_KEY);
    const claims = keys.map((key) => preferences.get(key));
    claims[claims.length - 1].onsuccess = () => {
      const current: ChimeSchedule | undefined = row.result;
      if (!current?.enabled || current.time !== schedule.time || (current.soundId || '') !== (schedule.soundId || '')
        || (settings.result?.value ?? '') !== revision) return;
      const now = Date.now();
      const histories = claims.map(({ result }) => playedHistory(result)
        .filter((entry) => entry.expiresAt === undefined || entry.expiresAt > now));
      const matching = histories.flatMap((history) => history.filter((entry) => entry.occurrence === occurrence));
      try {
        if (localStorage.getItem(legacyKey) === occurrence) {
          outcome.value = 'already-played';
          return;
        }
      } catch { /* IndexedDB is authoritative. */ }
      if (matching.length) {
        outcome.value = matching.some((entry) => entry.expiresAt === undefined) ? 'already-played' : 'deferred';
        return;
      }
      keys.forEach((key, index) => {
        preferences.put({ key, occurrence, history: [...histories[index], { occurrence, token, expiresAt }] });
      });
      outcome.value = 'reserved';
    };
  }, 'チャイムの再生状態を確認できませんでした');
  if (outcome.value !== 'reserved') return outcome.value;

  let settlement: Promise<void> | undefined;
  const settle = (completed: boolean) => {
    settlement ??= writeTransaction(PREFERENCES_STORE, (tx) => {
      const preferences = tx.objectStore(PREFERENCES_STORE);
      for (const key of keys) {
        const claim = preferences.get(key);
        claim.onsuccess = () => {
          const history: FiredChime[] = claim.result?.history ?? [];
          if (!history.some((entry) => entry.token === token)) return;
          const remaining = completed
            ? history.map((entry) => entry.token === token ? { occurrence, token } : entry)
            : history.filter((entry) => entry.token !== token);
          if (remaining.length) {
            preferences.put({ key, occurrence: remaining.at(-1)?.occurrence, history: remaining.slice(-CHIME_HISTORY_LIMIT) });
          } else preferences.delete(key);
        };
      }
    }, 'チャイムの再生記録を更新できませんでした');
    return settlement;
  };

  return { complete: () => settle(true), release: () => settle(false) };
}

export async function startChimeOnce(
  schedule: ChimeSchedule,
  occurrence: string,
  revision: string,
  expiresAt: number,
  start: () => boolean | Promise<boolean>,
): Promise<'started' | ChimePlaybackBlocked> {
  // Commit first so other tabs cannot play while this tab starts rendering audio.
  const claim = await reserveChimeOccurrence(schedule, occurrence, revision, expiresAt);
  if (typeof claim === 'string') return claim;
  let started = false;
  try {
    started = await start();
    return started ? 'started' : 'deferred';
  } finally {
    if (started) void claim.complete().catch(() => {});
    else await claim.release();
  }
}

export function deleteSchedule(id: string): Promise<void> {
  return writeTransaction([SCHEDULE_STORE, PREFERENCES_STORE], (tx) => {
    const store = tx.objectStore(SCHEDULE_STORE);
    const current = store.get(id);
    current.onsuccess = () => {
      if (current.result) preserveLegacyPlayback(tx, current.result);
    };
    store.delete(id);
    markChimeSettingsChanged(tx);
  }, '設定を削除できませんでした');
}

export async function putSound(sound: LibrarySound): Promise<boolean> {
  if (sound.blob.size > MAX_CUSTOM_AUDIO_BYTES) return false;
  const record = await storeAudioBytes(sound);
  let fits = false;
  await writeTransaction([SOUND_STORE, PREFERENCES_STORE], (tx) => {
    const store = tx.objectStore(SOUND_STORE);
    const request = store.getAll();
    request.onsuccess = () => {
      const records: (LibrarySound | StoredAudioBytes)[] = request.result;
      let total = record.bytes.byteLength;
      for (const item of records) {
        if (item.id !== record.id) total += 'blob' in item ? item.blob.size : item.bytes.byteLength;
      }
      fits = total <= MAX_CUSTOM_AUDIO_BYTES;
      if (fits) {
        store.put(record);
        markChimeSettingsChanged(tx);
      }
    };
  }, '音源を保存できませんでした');
  return fits;
}

export function deleteSoundAndUnassign(id: string): Promise<void> {
  return writeTransaction([SCHEDULE_STORE, SOUND_STORE, PREFERENCES_STORE], (tx) => {
    const scheduleStore = tx.objectStore(SCHEDULE_STORE);
    const request = scheduleStore.getAll();
    request.onsuccess = () => {
      (request.result as ChimeSchedule[]).forEach((schedule) => {
        if (schedule.soundId === id) scheduleStore.put({ ...schedule, soundId: '' });
      });
    };
    tx.objectStore(SOUND_STORE).delete(id);
    markChimeSettingsChanged(tx);
  }, '音源を削除できませんでした');
}

async function migrateLegacyAudio(schedules: StoredSchedule[]): Promise<void> {
  // Read Blob bytes first. IndexedDB transactions cannot wait for asynchronous Blob reads.
  const records = await Promise.all(schedules.flatMap(({ id, blob, fileName }) => blob instanceof Blob
    ? [storeAudioBytes({ id: createId(), name: fileName || '以前の音源', blob, addedAt: Date.now() })
      .then((record) => ({ id, record }), () => null)]
    : []));
  if (!records.some((entry) => entry !== null)) return;

  await writeTransaction([SCHEDULE_STORE, SOUND_STORE, PREFERENCES_STORE], (tx) => {
    const scheduleStore = tx.objectStore(SCHEDULE_STORE);
    const soundStore = tx.objectStore(SOUND_STORE);
    for (const entry of records) {
      if (!entry) continue;
      const request = scheduleStore.get(entry.id);
      request.onsuccess = () => {
        const current: StoredSchedule | undefined = request.result;
        if (!(current?.blob instanceof Blob)) return;
        delete current.blob;
        delete current.fileName;
        scheduleStore.put({ ...current, soundId: entry.record.id });
        soundStore.put(entry.record);
        markChimeSettingsChanged(tx);
      };
    }
  }, '既存の音源を移行できませんでした');
}

export async function replaceAllSettings(schedules: ChimeSchedule[], sounds: LibrarySound[]): Promise<void> {
  const records = await Promise.all(sounds.map(storeAudioBytes));
  return writeTransaction([SCHEDULE_STORE, SOUND_STORE, PREFERENCES_STORE], (tx) => {
    const scheduleStore = tx.objectStore(SCHEDULE_STORE);
    const soundStore = tx.objectStore(SOUND_STORE);
    const next = new Map(schedules.map((schedule) => [schedule.id, schedule.time]));
    const previous = scheduleStore.getAll();
    previous.onsuccess = () => {
      for (const schedule of previous.result as ChimeSchedule[]) {
        if (next.get(schedule.id) !== schedule.time) preserveLegacyPlayback(tx, schedule);
      }
    };
    scheduleStore.clear();
    soundStore.clear();
    schedules.forEach((schedule) => scheduleStore.put(schedule));
    records.forEach((record) => soundStore.put(record));
    markChimeSettingsChanged(tx);
  }, '設定を読み込めませんでした');
}

async function readChimeSettings(): Promise<ChimeSettings> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([SCHEDULE_STORE, SOUND_STORE, PREFERENCES_STORE], 'readonly');
    const schedules = tx.objectStore(SCHEDULE_STORE).getAll();
    const sounds = tx.objectStore(SOUND_STORE).getAll();
    const revision = tx.objectStore(PREFERENCES_STORE).get(SETTINGS_REVISION_KEY);
    tx.oncomplete = () => {
      const rows = (schedules.result as StoredSchedule[]).filter((item) => item && typeof item.time === 'string');
      resolve({
        schedules: rows.map((item) => ({ ...item, label: item.label ?? '' })).sort((a, b) => a.time.localeCompare(b.time)),
        sounds: unpackSounds(sounds.result).sort((a, b) => a.addedAt - b.addedAt),
        revision: revision.result?.value ?? '',
        needsAudioMigration: rows.some((item) => item.blob instanceof Blob),
      });
    };
    tx.onabort = () => reject(tx.error ?? new Error('設定を読み込めませんでした'));
  });
}

export async function loadSettings(): Promise<ChimeSettings> {
  const stored = await readChimeSettings();
  if (!stored.needsAudioMigration) return stored;
  try {
    await migrateLegacyAudio(stored.schedules);
    return await readChimeSettings();
  } catch {
    // Preserve available schedules even when a legacy sound is unreadable or storage is full.
    return stored;
  }
}
