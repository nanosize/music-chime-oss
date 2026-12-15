import { SPEAKER_PAGE_PATH } from '../protocol';

const encoder = new TextEncoder();

function asArrayBuffer(value: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy.buffer;
}

export interface SessionCrypto {
  sessionId: string;
  keyId: string;
  secretBytes: Uint8Array;
  audioKey: CryptoKey;
  assetIdentityKey: CryptoKey;
}

export interface InvitationData {
  version: 1;
  sessionId: string;
  inviteToken: string;
  keyId: string;
  secretBytes: Uint8Array;
}

export interface EncryptedAudioAsset {
  assetId: string;
  keyId: string;
  iv: string;
  ciphertext: ArrayBuffer;
  ciphertextHash: string;
  ciphertextSize: number;
}

export interface DecryptedAudioAsset {
  name: string;
  type: string;
  blob: Blob;
}

export function ensureCryptoAvailable(): void {
  if (!window.isSecureContext || !window.crypto?.subtle || !window.crypto.getRandomValues) {
    throw new Error('音源の暗号化にはHTTPSの安全な接続が必要です。localhost以外のHTTPでは利用できません。');
  }
}

export function createSessionSecret(): Uint8Array {
  ensureCryptoAvailable();
  return crypto.getRandomValues(new Uint8Array(32));
}

export function createKeyId(): string {
  ensureCryptoAvailable();
  return crypto.randomUUID();
}

export function encodeBase64Url(value: ArrayBuffer | Uint8Array): string {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.length, offset + 0x8000)));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function decodeBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > 256) throw new Error('招待URLの共有鍵が不正です');
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  let binary: string;
  try { binary = atob(padded); } catch { throw new Error('招待URLの共有鍵を読み取れません'); }
  const output = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) output[index] = binary.charCodeAt(index);
  return output;
}

export async function deriveSessionCrypto(secretBytes: Uint8Array, sessionId: string, keyId: string): Promise<SessionCrypto> {
  ensureCryptoAvailable();
  if (secretBytes.byteLength !== 32) throw new Error('共有鍵は256bitである必要があります');
  if (!/^[0-9a-f-]{36}$/i.test(sessionId) || !/^[0-9a-f-]{36}$/i.test(keyId)) throw new Error('セッション情報が不正です');
  const inputKey = await crypto.subtle.importKey('raw', asArrayBuffer(secretBytes), 'HKDF', false, ['deriveKey']);
  const salt = encoder.encode(`music-chime:speaker-sync:session:${sessionId}:v1`);
  const audioKey = await crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('music-chime/audio-encryption/v1'),
  }, inputKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const assetIdentityKey = await crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('music-chime/asset-identification/v1'),
  }, inputKey, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  return { sessionId, keyId, secretBytes, audioKey, assetIdentityKey };
}

export function buildInvitationUrl(origin: string, sessionId: string, inviteToken: string, keyId: string, secretBytes: Uint8Array): string {
  const url = new URL(SPEAKER_PAGE_PATH, origin);
  const fragment = new URLSearchParams({
    v: '1', session: sessionId, invite: inviteToken, keyId, key: encodeBase64Url(secretBytes),
  });
  url.hash = fragment.toString();
  return url.toString();
}

export function parseInvitation(hash: string): InvitationData {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  if (params.get('v') !== '1') throw new Error('招待URLのプロトコルに対応していません');
  const sessionId = params.get('session') ?? '';
  const inviteToken = params.get('invite') ?? '';
  const keyId = params.get('keyId') ?? '';
  const secret = params.get('key') ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(sessionId) || !/^[0-9a-f-]{36}$/i.test(keyId)
    || inviteToken.length < 32 || inviteToken.length > 256 || !secret) {
    throw new Error('招待URLの情報が不完全です');
  }
  const secretBytes = decodeBase64Url(secret);
  if (secretBytes.byteLength !== 32) throw new Error('共有鍵の長さが正しくありません');
  return { version: 1, sessionId, inviteToken, keyId, secretBytes };
}

export async function buildAssetAad(sessionId: string, keyId: string, assetId: string): Promise<Uint8Array> {
  return encoder.encode(`music-chime:speaker-sync:asset:v1\n${sessionId}\n${keyId}\n${assetId}`);
}

async function digestSha256(data: ArrayBuffer | Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data instanceof ArrayBuffer ? data : asArrayBuffer(data)));
}

export async function encryptLocalAudio(sound: { name: string; blob: Blob }, sessionCrypto: SessionCrypto): Promise<EncryptedAudioAsset> {
  ensureCryptoAvailable();
  const rawAudio = new Uint8Array(await sound.blob.arrayBuffer());
  const plainDigest = await digestSha256(rawAudio);
  const assetId = encodeBase64Url(await crypto.subtle.sign('HMAC', sessionCrypto.assetIdentityKey, asArrayBuffer(plainDigest)));
  const metadata = encoder.encode(JSON.stringify({
    version: 1,
    name: sound.name.slice(0, 256),
    type: sound.blob.type.slice(0, 160) || 'application/octet-stream',
    size: rawAudio.byteLength,
    sha256: encodeBase64Url(plainDigest),
  }));
  if (metadata.byteLength > 16 * 1024) throw new Error('音源情報が大きすぎます');
  const plaintext = new Uint8Array(4 + metadata.byteLength + rawAudio.byteLength);
  new DataView(plaintext.buffer).setUint32(0, metadata.byteLength, false);
  plaintext.set(metadata, 4);
  plaintext.set(rawAudio, 4 + metadata.byteLength);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = await buildAssetAad(sessionCrypto.sessionId, sessionCrypto.keyId, assetId);
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv: asArrayBuffer(iv), additionalData: asArrayBuffer(additionalData), tagLength: 128,
  }, sessionCrypto.audioKey, asArrayBuffer(plaintext));
  const ciphertextHash = encodeBase64Url(await digestSha256(ciphertext));
  rawAudio.fill(0);
  plaintext.fill(0);
  return {
    assetId,
    keyId: sessionCrypto.keyId,
    iv: encodeBase64Url(iv),
    ciphertext,
    ciphertextHash,
    ciphertextSize: ciphertext.byteLength,
  };
}

export async function decryptLocalAudio(
  ciphertext: ArrayBuffer,
  metadata: { assetId: string; keyId: string; iv: string; ciphertextHash?: string },
  sessionCrypto: SessionCrypto,
): Promise<DecryptedAudioAsset> {
  ensureCryptoAvailable();
  if (metadata.keyId !== sessionCrypto.keyId) throw new Error('この音源は現在の共有鍵に対応していません');
  const iv = decodeBase64Url(metadata.iv);
  if (iv.byteLength !== 12) throw new Error('音源のIVが不正です');
  if (metadata.ciphertextHash) {
    const actualHash = encodeBase64Url(await digestSha256(ciphertext));
    if (actualHash !== metadata.ciphertextHash) throw new Error('暗号化音源が破損しています');
  }
  const additionalData = await buildAssetAad(sessionCrypto.sessionId, sessionCrypto.keyId, metadata.assetId);
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: asArrayBuffer(iv), additionalData: asArrayBuffer(additionalData), tagLength: 128,
    }, sessionCrypto.audioKey, ciphertext);
  } catch {
    throw new Error('音源の復号に失敗しました。共有鍵または認証タグが一致しません。');
  }
  const bytes = new Uint8Array(plaintext);
  if (bytes.byteLength < 4) throw new Error('復号した音源の形式が不正です');
  const headerSize = new DataView(plaintext).getUint32(0, false);
  if (headerSize < 2 || headerSize > 16 * 1024 || headerSize > bytes.byteLength - 4) throw new Error('復号した音源メタデータが不正です');
  let header: { version?: unknown; name?: unknown; type?: unknown; size?: unknown; sha256?: unknown };
  try { header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headerSize))) as typeof header; }
  catch { throw new Error('復号した音源メタデータを読み取れません'); }
  const audioBytes = bytes.subarray(4 + headerSize);
  if (header.version !== 1 || !Number.isInteger(header.size) || header.size !== audioBytes.byteLength
    || typeof header.name !== 'string' || typeof header.type !== 'string' || typeof header.sha256 !== 'string') {
    throw new Error('復号した音源の情報が一致しません');
  }
  const plainDigest = await digestSha256(audioBytes);
  if (encodeBase64Url(plainDigest) !== header.sha256) throw new Error('復号した音源のハッシュが一致しません');
  const expectedAssetId = encodeBase64Url(await crypto.subtle.sign('HMAC', sessionCrypto.assetIdentityKey, asArrayBuffer(plainDigest)));
  if (expectedAssetId !== metadata.assetId) throw new Error('音源識別子が一致しません');
  const blob = new Blob([audioBytes], { type: header.type });
  bytes.fill(0);
  return { name: header.name, type: header.type, blob };
}
