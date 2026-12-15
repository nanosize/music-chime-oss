import { audioTimeForPerformance } from './outputClock';
import type { ScheduledChime } from './chimeScheduler';

const STANDARD_TONES = [659.25, 783.99, 987.77];

export function createGeneratedStandardChime(context: BaseAudioContext): AudioBuffer {
  const sampleRate = context.sampleRate;
  const duration = 1.08;
  const buffer = context.createBuffer(1, Math.ceil(sampleRate * duration), sampleRate);
  const samples = buffer.getChannelData(0);
  STANDARD_TONES.forEach((frequency, index) => {
    const start = index * 0.24;
    const end = start + 0.54;
    const first = Math.floor(start * sampleRate);
    const last = Math.min(samples.length, Math.ceil(end * sampleRate));
    for (let sampleIndex = first; sampleIndex < last; sampleIndex += 1) {
      const time = sampleIndex / sampleRate - start;
      const envelope = time < 0.035
        ? time / 0.035
        : Math.max(0, 1 - (time - 0.035) / (0.54 - 0.035));
      samples[sampleIndex] += Math.sin(2 * Math.PI * frequency * time) * 0.45 * envelope;
    }
  });
  return buffer;
}

/** Convert a shared client performance timestamp to Web Audio's output clock. */
export function scheduleBufferAtPerformance(
  context: AudioContext,
  buffer: AudioBuffer,
  targetClientTimeMs: number,
  gainValue = 1,
): ScheduledChime | null {
  if (context.state !== 'running' || !Number.isFinite(targetClientTimeMs) || !Number.isFinite(gainValue)) return null;
  const targetAudioTime = audioTimeForPerformance(context, targetClientTimeMs);
  const startAt = Math.max(context.currentTime + 0.015, targetAudioTime);
  if (targetAudioTime < context.currentTime - 0.03) return null;

  const source = context.createBufferSource();
  const gain = context.createGain();
  source.buffer = buffer;
  gain.gain.value = Math.max(0, Math.min(4, gainValue));
  source.connect(gain);
  gain.connect(context.destination);
  let onEnded: (() => void) | undefined;
  source.addEventListener('ended', () => {
    source.disconnect();
    gain.disconnect();
    onEnded?.();
  }, { once: true });
  try {
    source.start(startAt);
  } catch {
    source.disconnect();
    gain.disconnect();
    return null;
  }
  return {
    hasStarted: () => context.currentTime > startAt,
    cancel: () => {
      source.disconnect();
      try { source.stop(); } catch { /* the sound may have ended */ }
    },
    onEnded: (callback) => { onEnded = callback; },
  };
}
