import { audioTimeForPerformance } from './outputClock';
import { requestPlaybackAudioSession } from '../playbackAudioSession';
import type { ScheduledChime } from './chimeScheduler';
import { waitForAudioOperation } from './audioOperation';

export interface AudioEngineDiagnostics {
  state: string;
  sampleRate: number;
  baseLatencyMs: number | null;
  outputLatencyMs: number | null;
  outputTimestampSupported: boolean;
}

const CONTEXT_RESUME_TIMEOUT_MS = 2_500;
export class SynchronizedAudioEngine {
  private context: AudioContext | null = null;
  private syncOutputGain: GainNode | null = null;
  constructor(private readonly onState?: (state: string) => void, private readonly requireSyncLease = false) {}

  async unlockFromGesture(): Promise<boolean> {
    requestPlaybackAudioSession();
    if (this.context?.state === 'closed') {
      this.dispose();
    }
    if (!this.context) {
      const AudioContextClass = window.AudioContext
        ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextClass) return false;
      try {
        this.context = new AudioContextClass();
        if (this.requireSyncLease) {
          this.syncOutputGain = this.context.createGain();
          this.syncOutputGain.gain.value = 0;
          this.syncOutputGain.connect(this.context.destination);
        }
        const context = this.context;
        context.addEventListener('statechange', () => {
          if (this.context !== context) return;
          this.onState?.(context.state);
        });
      } catch {
        this.dispose();
        return false;
      }
    }
    const context = this.context;
    try {
      if (context.state !== 'running') await waitForAudioOperation(context.resume(), CONTEXT_RESUME_TIMEOUT_MS);
      return this.context === context && context.state === 'running';
    } catch {
      return false;
    }
  }

  setSyncOutputDuration(durationMs: number): void {
    const context = this.context;
    const gain = this.syncOutputGain?.gain;
    if (!context || !gain) return;
    const now = context.currentTime;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(durationMs > 0 ? 1 : 0, now);
    // The audio renderer enforces this deadline even if JavaScript timers are suspended.
    if (durationMs > 0) gain.setValueAtTime(0, now + durationMs / 1000);
  }

  scheduleChime(buffer: AudioBuffer, targetClientTimeMs: number, gainValue = 1, output: 'sync' | 'local' = 'sync'): ScheduledChime | null {
    const context = this.context;
    if (!context || context.state !== 'running' || !Number.isFinite(targetClientTimeMs) || !Number.isFinite(gainValue)) return null;
    const startAt = this.audioTimeForClientPerformance(targetClientTimeMs);
    if (startAt < context.currentTime - 0.03) return null;
    const source = context.createBufferSource();
    const gain = context.createGain();
    source.buffer = buffer;
    gain.gain.value = Math.max(0, Math.min(4, gainValue));
    source.connect(gain);
    gain.connect(output === 'local' ? context.destination : this.syncOutputGain ?? context.destination);
    let onEnded: (() => void) | undefined;
    source.addEventListener('ended', () => {
      source.disconnect();
      gain.disconnect();
      onEnded?.();
    }, { once: true });
    try { source.start(startAt); }
    catch {
      source.disconnect();
      gain.disconnect();
      return null;
    }
    return {
      hasStarted: () => context.currentTime > startAt,
      cancel: () => {
        source.disconnect();
        try { source.stop(); } catch { /* source may have ended */ }
      },
      onEnded: (callback) => { onEnded = callback; },
    };
  }

  getAudioContext(): AudioContext | null { return this.context; }

  getDiagnostics(): AudioEngineDiagnostics {
    return {
      state: this.context?.state ?? 'unavailable',
      sampleRate: this.context?.sampleRate ?? 0,
      baseLatencyMs: Number.isFinite(this.context?.baseLatency) ? (this.context?.baseLatency ?? 0) * 1000 : null,
      outputLatencyMs: Number.isFinite(this.context?.outputLatency) ? (this.context?.outputLatency ?? 0) * 1000 : null,
      outputTimestampSupported: typeof this.context?.getOutputTimestamp === 'function',
    };
  }

  dispose(): void {
    const context = this.context;
    this.context = null;
    this.syncOutputGain = null;
    if (context && context.state !== 'closed') void context.close().catch(() => {});
  }
  private audioTimeForClientPerformance(targetClientMs: number): number {
    if (!this.context) return 0;
    return audioTimeForPerformance(this.context, targetClientMs);
  }
}
