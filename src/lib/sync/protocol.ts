export const SPEAKER_SYNC_PROTOCOL_VERSION = 1;
export const SPEAKER_PAGE_PATH = '/speaker';
export const SPEAKER_PAGE_PATHS = [SPEAKER_PAGE_PATH, `${SPEAKER_PAGE_PATH}/`, `${SPEAKER_PAGE_PATH}.html`];
export const SPEAKER_SYNC_HOST_STORAGE_KEY = 'music-chime:speaker-sync:host:v1';
export const SPEAKER_SYNC_DEVICE_STORAGE_KEY = 'music-chime:speaker-sync:device:v1';
export const SPEAKER_SYNC_DELAY_STORAGE_KEY = 'music-chime:speaker-sync:manual-delay:v1';
export const SPEAKER_SYNC_UNLOCKED_KEY = 'music-chime:speaker-sync:unlocked:v1';
export const SPEAKER_SYNC_UNAVAILABLE = '同期は現在利用できません。時間をおいて再接続してください。';
export const SYNC_CHIME_MIN_LEAD_MS = 120;

export function isSyncUnavailable(status: number): boolean {
  return status === 429 || status >= 500;
}

export type SpeakerRole = 'host' | 'speaker';
export type SpeakerStatus = 'idle' | 'connecting' | 'lan-connecting' | 'clock-syncing' | 'connected' | 'reconnecting' | 'ended' | 'error';
export interface SpeakerMetrics {
  rttMs: number;
  clockOffsetMs: number;
  syncErrorMs: number | null;
  audioState: string;
  sampleRate?: number;
  baseLatencyMs?: number | null;
  outputLatencyMs?: number | null;
  updatedAt?: number;
}

export interface SpeakerDevice {
  deviceId: string;
  connected: boolean;
  connectedAt: number;
  calibrationMs: number;
  metrics: SpeakerMetrics | null;
  audioError?: string;
  chimeError?: string;
}

export interface SyncMessage {
  version: number;
  type: string;
  [key: string]: unknown;
}
