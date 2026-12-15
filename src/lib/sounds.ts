import type { BuiltInSound, ChimeSound, LibrarySound } from '../types';

export const MAX_CUSTOM_AUDIO_KILOBYTES = 5_000;
export const MAX_CUSTOM_AUDIO_BYTES = MAX_CUSTOM_AUDIO_KILOBYTES * 1024;

export const BUILT_IN_SOUNDS: BuiltInSound[] = [];

export function resolveSound(soundId: string, sounds: LibrarySound[]): ChimeSound | null {
  return sounds.find((sound) => sound.id === soundId)
    ?? BUILT_IN_SOUNDS.find((sound) => sound.id === soundId)
    ?? null;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '音源ファイル';
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function createId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `chime-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
