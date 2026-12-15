import type { SessionCrypto } from './crypto/keys';
import type { SpeakerRole } from './protocol';

const DATABASE_NAME = 'music-chime-speaker-sync';
const DATABASE_VERSION = 1;
const PAIRING_STORE = 'pairings';
const encoder = new TextEncoder();

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy.buffer;
}

export interface PairingRecord {
  id: string;
  protocolVersion: 1;
  sessionId: string;
  deviceId: string;
  role: SpeakerRole;
  keyId: string;
  audioKey: CryptoKey;
  assetIdentityKey: CryptoKey;
  pairedAt: number;
  lastConnectedAt: number;
  wrapKey?: CryptoKey;
  secretIv?: ArrayBuffer;
  wrappedSecret?: ArrayBuffer;
}

let databasePromise: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(PAIRING_STORE)) {
        request.result.createObjectStore(PAIRING_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => { database.close(); databasePromise = null; };
      resolve(database);
    };
    request.onerror = () => { databasePromise = null; reject(request.error ?? new Error('ペアリング保存領域を開けません')); };
    request.onblocked = () => { databasePromise = null; reject(new Error('別のタブがペアリング保存領域を使用しています')); };
  });
  return databasePromise;
}

async function withStore<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(PAIRING_STORE, mode);
    const request = action(transaction.objectStore(PAIRING_STORE));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('ペアリング情報を読み書きできません'));
    transaction.onabort = () => reject(transaction.error ?? new Error('ペアリング保存に失敗しました'));
  });
}

async function requestPersistentStorage(): Promise<void> {
  try {
    if (navigator.storage?.persist) await navigator.storage.persist();
  } catch { /* persistence is a best-effort request */ }
}

function pairingId(role: SpeakerRole, sessionId: string, deviceId: string): string {
  return `${role}:${sessionId}:${deviceId || 'host'}`;
}

async function verifyCryptoKeyClone(id: string, expectedSecret?: Uint8Array): Promise<void> {
  const record = await withStore<PairingRecord | undefined>('readonly', (store) => store.get(id));
  if (!record || record.audioKey?.type !== 'secret' || record.audioKey.extractable !== false
    || record.audioKey.algorithm.name !== 'AES-GCM'
    || !record.audioKey.usages.includes('encrypt') || !record.audioKey.usages.includes('decrypt')
    || record.assetIdentityKey?.type !== 'secret' || record.assetIdentityKey.extractable !== false) {
    throw new Error('このブラウザーはCryptoKeyのIndexedDB保存に対応していません');
  }
  const hmacAlgorithm = record.assetIdentityKey.algorithm as HmacKeyAlgorithm;
  if (hmacAlgorithm.name !== 'HMAC' || hmacAlgorithm.hash.name !== 'SHA-256'
    || !record.assetIdentityKey.usages.includes('sign')) {
    throw new Error('このブラウザーはCryptoKeyのIndexedDB保存に対応していません');
  }

  // Read-after-write alone is not enough: some browsers can clone a CryptoKey
  // but cannot use the restored key. Exercise each saved key without exporting it.
  const probe = encoder.encode('music-chime:CryptoKey persistence check:v1');
  const probeIv = crypto.getRandomValues(new Uint8Array(12));
  const encryptedProbe = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: probeIv }, record.audioKey, probe);
  const decryptedProbe = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: probeIv }, record.audioKey, encryptedProbe));
  if (decryptedProbe.byteLength !== probe.byteLength || decryptedProbe.some((value, index) => value !== probe[index])) {
    throw new Error('保存した音源鍵を復元後に利用できません');
  }
  const signature = await crypto.subtle.sign('HMAC', record.assetIdentityKey, probe);
  if (signature.byteLength !== 32) throw new Error('保存した識別鍵を復元後に利用できません');

  if (expectedSecret) {
    const wrapKey = record.wrapKey;
    if (!wrapKey || wrapKey.type !== 'secret' || wrapKey.extractable !== false || wrapKey.algorithm.name !== 'AES-GCM'
      || !wrapKey.usages.includes('decrypt') || !record.secretIv || !record.wrappedSecret) {
      throw new Error('親機の共有鍵を安全に保存できませんでした');
    }
    const restored = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.secretIv }, wrapKey, record.wrappedSecret));
    const matches = restored.byteLength === expectedSecret.byteLength
      && restored.every((value, index) => value === expectedSecret[index]);
    restored.fill(0);
    if (!matches) throw new Error('親機の共有鍵をIndexedDBから復元できませんでした');
  }
}

export async function saveHostPairing(sessionCrypto: SessionCrypto, pairedAt = Date.now()): Promise<boolean> {
  void requestPersistentStorage();
  const id = pairingId('host', sessionCrypto.sessionId, '');
  try {
    const wrapKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const secretIv = crypto.getRandomValues(new Uint8Array(12));
    const wrappedSecret = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: secretIv }, wrapKey, toArrayBuffer(sessionCrypto.secretBytes));
    const record: PairingRecord = {
      id, protocolVersion: 1, sessionId: sessionCrypto.sessionId, deviceId: '', role: 'host', keyId: sessionCrypto.keyId,
      audioKey: sessionCrypto.audioKey, assetIdentityKey: sessionCrypto.assetIdentityKey,
      pairedAt, lastConnectedAt: Date.now(), wrapKey, secretIv: secretIv.buffer, wrappedSecret,
    };
    await withStore('readwrite', (store) => store.put(record));
    await verifyCryptoKeyClone(id, sessionCrypto.secretBytes);
    return true;
  } catch {
    await deletePairingById(id).catch(() => {});
    return false;
  }
}

export async function saveSpeakerPairing(
  sessionCrypto: SessionCrypto,
  deviceId: string,
  pairedAt = Date.now(),
): Promise<boolean> {
  void requestPersistentStorage();
  const id = pairingId('speaker', sessionCrypto.sessionId, deviceId);
  try {
    const record: PairingRecord = {
      id, protocolVersion: 1, sessionId: sessionCrypto.sessionId, deviceId, role: 'speaker', keyId: sessionCrypto.keyId,
      audioKey: sessionCrypto.audioKey, assetIdentityKey: sessionCrypto.assetIdentityKey,
      pairedAt, lastConnectedAt: Date.now(),
    };
    await withStore('readwrite', (store) => store.put(record));
    await verifyCryptoKeyClone(id);
    return true;
  } catch {
    await deletePairingById(id).catch(() => {});
    return false;
  }
}

export async function loadPairings(role: SpeakerRole): Promise<PairingRecord[]> {
  const records = await withStore<PairingRecord[]>('readonly', (store) => store.getAll());
  return records.filter((record) => record?.role === role && record.protocolVersion === 1)
    .sort((left, right) => right.lastConnectedAt - left.lastConnectedAt);
}

export async function loadLatestPairing(role: SpeakerRole): Promise<PairingRecord | null> {
  return (await loadPairings(role))[0] ?? null;
}

export async function touchPairing(record: PairingRecord): Promise<void> {
  await withStore('readwrite', (store) => store.put({ ...record, lastConnectedAt: Date.now() }));
}

export async function unwrapHostSecret(record: PairingRecord): Promise<Uint8Array> {
  if (record.role !== 'host' || !record.wrapKey || !record.secretIv || !record.wrappedSecret) {
    throw new Error('親機の暗号鍵を復元できません');
  }
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.secretIv }, record.wrapKey, record.wrappedSecret);
  if (plaintext.byteLength !== 32) throw new Error('保存された共有鍵の形式が不正です');
  return new Uint8Array(plaintext);
}

export async function deletePairingById(id: string): Promise<void> {
  await withStore('readwrite', (store) => store.delete(id));
}

export async function deletePairing(role: SpeakerRole, sessionId?: string, deviceId?: string): Promise<void> {
  const records = await withStore<PairingRecord[]>('readonly', (store) => store.getAll());
  const matching = records.filter((record) => record?.role === role
    && (!sessionId || record.sessionId === sessionId)
    && (!deviceId || record.deviceId === deviceId));
  if (!matching.length) return;
  const database = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(PAIRING_STORE, 'readwrite');
    const store = transaction.objectStore(PAIRING_STORE);
    matching.forEach((record) => store.delete(record.id));
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('ペアリング情報を削除できません'));
    transaction.onabort = () => reject(transaction.error ?? new Error('ペアリング情報を削除できません'));
  });
}
