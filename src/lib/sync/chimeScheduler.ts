import { AudioOperationTimeout, waitForAudioOperation } from './audioOperation';

export type ChimeSoundType = 'generated' | 'built-in' | 'encrypted';
export type ChimeScheduleStatus = 'preparing' | 'scheduled' | 'skipped' | 'failed' | 'cancelled';

export class RetryableChimePreparationError extends Error {}

export interface ChimeEvent {
  eventId: string;
  scheduleId: string;
  revision: number;
  soundId: string;
  soundType: ChimeSoundType;
  startAtServerMs: number;
  durationSec: number;
  gain: number;
  assetId?: string;
  keyId?: string;
}

export interface ChimeClockSnapshot {
  /** Estimated server performance.now() time, in milliseconds. */
  serverNowMs: number;
  /** serverNowMs = client performance.now() + clockOffsetMs. */
  clockOffsetMs: number;
  /** Positive values move output later than the shared server timeline. */
  manualDelayMs: number;
}

export interface ScheduledChime {
  cancel: () => void;
  hasStarted?: () => boolean;
  /** Called by the audio implementation after the source has naturally ended. */
  onEnded?: (callback: () => void) => void;
}

export interface ChimeSchedulerAdapter<TPrepared> {
  clock: () => ChimeClockSnapshot;
  isOutputRunning: () => boolean;
  /** Fetch/decrypt/decode must complete before schedule() is called. */
  prepare: (event: ChimeEvent, signal: AbortSignal) => Promise<TPrepared>;
  /** Must reserve the sound on an audio clock at targetClientTimeMs, never with setTimeout. */
  schedule: (event: ChimeEvent, prepared: TPrepared, targetClientTimeMs: number) => ScheduledChime | null;
  release: (prepared: TPrepared) => void;
  onStatus?: (event: ChimeEvent, status: ChimeScheduleStatus, detail?: string) => void;
}

interface PendingEvent {
  event: ChimeEvent;
  abortController: AbortController;
  attempts: number;
  retryTimer?: number;
}

interface ScheduledEvent<TPrepared> {
  event: ChimeEvent;
  prepared: TPrepared;
  scheduled: ScheduledChime;
  targetClientTimeMs: number;
  outputRecoveryTimer?: number;
}

export interface ChimeSchedulerOptions {
  /** Past/near-past events are discarded rather than played late. Default: 250ms. */
  minimumLeadTimeMs?: number;
  /** Bound encrypted audio and decode memory pressure. Default: 2. */
  maxConcurrentPreparations?: number;
  /** Bound the in-memory duplicate guard. Default: 512. */
  maxRememberedEvents?: number;
  playedOccurrences?: Set<number>;
  savePlayedOccurrences?: (occurrences: ReadonlySet<number>) => void;
}

const MAX_EVENT_ID_LENGTH = 160;
const MAX_SCHEDULE_ID_LENGTH = 160;
const MAX_SOUND_ID_LENGTH = 160;
const MAX_ASSET_ID_LENGTH = 128;
const PREPARATION_TIMEOUT_MS = 5000;
const MAX_PREPARATION_ATTEMPTS = 5;
const CLOCK_RESCHEDULE_THRESHOLD_MS = 12;
export const CHIME_OUTPUT_RECOVERY_MS = 5000;
export const SCHEDULED_CHIME_RECOVERY_MS = 120_000;

export function scheduledOccurrenceMs(event: ChimeEvent): number | undefined {
  const prefix = `${event.scheduleId}:`;
  const suffix = `:${event.revision}`;
  if (!event.eventId.startsWith(prefix) || !event.eventId.endsWith(suffix)) return;
  const timestamp = event.eventId.slice(prefix.length, -suffix.length);
  if (!/^\d+$/.test(timestamp)) return;
  const occurrence = Number(timestamp);
  if (Number.isFinite(new Date(occurrence).getTime())) return occurrence;
}

export function isChimeEvent(value: unknown): value is ChimeEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Partial<ChimeEvent>;
  if (typeof event.eventId !== 'string' || event.eventId.length < 1 || event.eventId.length > MAX_EVENT_ID_LENGTH) return false;
  if (typeof event.scheduleId !== 'string' || event.scheduleId.length < 1 || event.scheduleId.length > MAX_SCHEDULE_ID_LENGTH) return false;
  if (!Number.isInteger(event.revision) || (event.revision ?? 0) < 1) return false;
  if (typeof event.soundId !== 'string' || event.soundId.length < 1 || event.soundId.length > MAX_SOUND_ID_LENGTH) return false;
  if (!['generated', 'built-in', 'encrypted'].includes(event.soundType ?? '')) return false;
  if (!Number.isFinite(event.startAtServerMs) || (event.startAtServerMs ?? -1) < 0) return false;
  if (!Number.isFinite(event.durationSec) || (event.durationSec ?? -1) <= 0 || (event.durationSec ?? 0) > 120) return false;
  if (!Number.isFinite(event.gain) || (event.gain ?? -1) < 0 || (event.gain ?? 0) > 4) return false;
  if (event.soundType === 'encrypted') {
    return typeof event.assetId === 'string' && event.assetId.length > 0 && event.assetId.length <= MAX_ASSET_ID_LENGTH
      && typeof event.keyId === 'string' && /^[0-9a-f-]{36}$/i.test(event.keyId);
  }
  return event.assetId === undefined && event.keyId === undefined;
}

/**
 * Prepares chime assets ahead of their scheduled time and hands them to a
 * Web Audio adapter only when enough future time remains to schedule them.
 * Replayed websocket snapshots and stale schedule revisions are ignored.
 */
export class ChimeScheduler<TPrepared> {
  private readonly minimumLeadTimeMs: number;
  private readonly maxConcurrentPreparations: number;
  private readonly maxRememberedEvents: number;
  private pending = new Map<string, PendingEvent>();
  private scheduled = new Map<string, ScheduledEvent<TPrepared>>();
  private deferred = new Map<string, ChimeEvent>();
  private queue: string[] = [];
  private rememberedEventIds = new Set<string>();
  private readonly playedOccurrences: Set<number>;
  private readonly savePlayedOccurrences?: ChimeSchedulerOptions['savePlayedOccurrences'];
  private latestScheduleRevision = new Map<string, number>();
  private activePreparations = new Set<PendingEvent>();
  private yieldedPreparations = new WeakSet<AbortController>();
  private closed = false;
  private outputAvailable = true;

  constructor(private readonly adapter: ChimeSchedulerAdapter<TPrepared>, options: ChimeSchedulerOptions = {}) {
    this.minimumLeadTimeMs = Math.max(0, options.minimumLeadTimeMs ?? 250);
    this.maxConcurrentPreparations = Math.max(1, Math.floor(options.maxConcurrentPreparations ?? 2));
    this.maxRememberedEvents = Math.max(32, Math.floor(options.maxRememberedEvents ?? 512));
    this.playedOccurrences = options.playedOccurrences ?? new Set();
    this.savePlayedOccurrences = options.savePlayedOccurrences;
  }

  receive(value: unknown): boolean {
    if (this.closed || !isChimeEvent(value)) return false;
    const event = value;
    if (this.rememberedEventIds.has(event.eventId) || this.pending.has(event.eventId)
      || this.scheduled.has(event.eventId) || this.deferred.has(event.eventId)) return false;
    const occurrence = scheduledOccurrenceMs(event);
    if (occurrence !== undefined) {
      this.recordStartedOccurrences();
      if (this.playedOccurrences.has(occurrence)) return false;
    }

    const outputReady = this.outputAvailable && this.adapter.isOutputRunning();
    if (outputReady) {
      const { serverNowMs, manualDelayMs } = this.adapter.clock();
      if (!Number.isFinite(serverNowMs) || !Number.isFinite(manualDelayMs)
        || event.startAtServerMs - serverNowMs + Math.min(0, manualDelayMs) < this.minimumLeadTimeMs) {
        this.emit(event, 'skipped', 'scheduled time is no longer safely in the future');
        this.remember(event.eventId);
        return false;
      }
    }

    const lastRevision = this.latestScheduleRevision.get(event.scheduleId) ?? 0;
    if (event.revision < lastRevision) {
      this.emit(event, 'skipped', 'stale schedule revision');
      this.remember(event.eventId);
      return false;
    }
    if (event.revision > lastRevision) this.cancelSchedule(event.scheduleId, event.revision - 1);
    if (occurrence !== undefined) {
      for (const { event: existing } of [...this.pending.values(), ...this.scheduled.values()]) {
        if (scheduledOccurrenceMs(existing) !== occurrence) continue;
        if (this.scheduled.get(existing.eventId)?.scheduled.hasStarted?.()) this.recordPlayedOccurrence(existing);
        else this.cancelEvent(existing.eventId);
      }
      for (const existing of this.deferred.values()) {
        if (scheduledOccurrenceMs(existing) === occurrence) this.cancelEvent(existing.eventId);
      }
    }
    if (occurrence !== undefined && this.playedOccurrences.has(occurrence)) return false;
    this.latestScheduleRevision.set(event.scheduleId, event.revision);

    if (!outputReady) {
      this.defer(event);
      return true;
    }

    const pending: PendingEvent = {
      event,
      abortController: new AbortController(),
      attempts: 0,
    };
    this.pending.set(event.eventId, pending);
    this.remember(event.eventId);
    this.emit(event, 'preparing');
    this.enqueuePreparation(event.eventId);
    return true;
  }

  setOutputAvailable(available: boolean): void {
    if (this.closed) return;
    this.outputAvailable = available;
    if (!available) {
      const events = [
        ...Array.from(this.pending.values(), ({ event }) => event),
        ...Array.from(this.scheduled.values(), ({ event }) => event),
      ];
      for (const event of events) {
        const playback = this.scheduled.get(event.eventId);
        if (playback?.scheduled.hasStarted?.()) {
          this.recordPlayedOccurrence(event);
          const recoveryMs = scheduledOccurrenceMs(event) === undefined ? CHIME_OUTPUT_RECOVERY_MS : SCHEDULED_CHIME_RECOVERY_MS;
          playback.outputRecoveryTimer ??= window.setTimeout(() => this.cancelEvent(event.eventId), recoveryMs);
          continue;
        }
        this.cancelEvent(event.eventId);
        this.defer(event);
      }
      return;
    }
    for (const playback of this.scheduled.values()) {
      window.clearTimeout(playback.outputRecoveryTimer);
      playback.outputRecoveryTimer = undefined;
    }
    const events = [...this.deferred.values()];
    this.deferred.clear();
    for (const event of events) {
      this.rememberedEventIds.delete(event.eventId);
      this.receive(event);
    }
  }

  updateClock(): void {
    this.updateReservations(CLOCK_RESCHEDULE_THRESHOLD_MS);
  }

  updateManualDelay(): void {
    this.updateReservations(0);
  }

  private updateReservations(minimumAdjustmentMs: number): void {
    if (this.closed || !this.outputAvailable || !this.adapter.isOutputRunning()) return;
    const { serverNowMs, clockOffsetMs, manualDelayMs } = this.adapter.clock();
    if (![serverNowMs, clockOffsetMs, manualDelayMs].every(Number.isFinite)) return;
    const clientNowMs = serverNowMs - clockOffsetMs;
    for (const { event, prepared, scheduled, targetClientTimeMs } of this.scheduled.values()) {
      if (scheduled.hasStarted?.()) continue;
      const nextTarget = event.startAtServerMs - clockOffsetMs + manualDelayMs;
      const adjustment = Math.abs(nextTarget - targetClientTimeMs);
      if (!adjustment || adjustment < minimumAdjustmentMs) continue;
      const leadMs = Math.min(targetClientTimeMs, nextTarget) - clientNowMs;
      if (leadMs < this.minimumLeadTimeMs) continue;
      const replacement = this.adapter.schedule(event, prepared, nextTarget);
      if (!replacement) continue;
      this.trackScheduled(event, prepared, replacement, nextTarget);
      scheduled.cancel();
    }
  }

  /** Cancel future reservations when the schedule changes. A playing occurrence can finish. */
  cancelSchedule(scheduleId: string, throughRevision = Number.MAX_SAFE_INTEGER): number {
    let cancelled = 0;
    if (throughRevision < Number.MAX_SAFE_INTEGER) {
      this.latestScheduleRevision.set(scheduleId, Math.max(this.latestScheduleRevision.get(scheduleId) ?? 0, throughRevision + 1));
    }
    const events = [
      ...Array.from(this.pending.values(), ({ event }) => event),
      ...Array.from(this.scheduled.values(), ({ event }) => event),
      ...this.deferred.values(),
    ];
    for (const event of events) {
      if (event.scheduleId !== scheduleId || event.revision > throughRevision) continue;
      if (scheduledOccurrenceMs(event) !== undefined && this.scheduled.get(event.eventId)?.scheduled.hasStarted?.()) {
        this.recordPlayedOccurrence(event);
        continue;
      }
      if (this.cancelEvent(event.eventId)) cancelled += 1;
    }
    return cancelled;
  }

  cancelEvent(eventId: string): boolean {
    const deferred = this.deferred.get(eventId);
    if (deferred) {
      this.deferred.delete(eventId);
      this.remember(eventId);
      this.emit(deferred, 'cancelled');
      return true;
    }
    const pending = this.pending.get(eventId);
    if (pending) {
      window.clearTimeout(pending.retryTimer);
      pending.abortController.abort();
      this.pending.delete(eventId);
      this.queue = this.queue.filter((queuedId) => queuedId !== eventId);
      this.emit(pending.event, 'cancelled');
      return true;
    }
    const item = this.scheduled.get(eventId);
    if (!item) return false;
    window.clearTimeout(item.outputRecoveryTimer);
    if (item.scheduled.hasStarted?.()) this.recordPlayedOccurrence(item.event);
    item.scheduled.cancel();
    this.adapter.release(item.prepared);
    this.scheduled.delete(eventId);
    this.emit(item.event, 'cancelled');
    return true;
  }

  recordStartedOccurrences(): void {
    for (const { event, scheduled } of this.scheduled.values()) {
      if (scheduled.hasStarted?.()) this.recordPlayedOccurrence(event);
    }
  }

  hasStartedChime(): boolean {
    return [...this.scheduled.values()].some(({ scheduled }) => scheduled.hasStarted?.());
  }

  private recordPlayedOccurrence(event: ChimeEvent): void {
    const occurrence = scheduledOccurrenceMs(event);
    if (occurrence === undefined || this.playedOccurrences.has(occurrence)) return;
    this.playedOccurrences.add(occurrence);
    while (this.playedOccurrences.size > this.maxRememberedEvents) {
      const oldest = this.playedOccurrences.values().next().value;
      if (oldest !== undefined) this.playedOccurrences.delete(oldest);
    }
    this.savePlayedOccurrences?.(this.playedOccurrences);
  }

  private enqueuePreparation(eventId: string, allowYield = true): void {
    this.queue.push(eventId);
    this.queue.sort((left, right) => {
      const leftTime = this.pending.get(left)?.event.startAtServerMs ?? Number.MAX_SAFE_INTEGER;
      const rightTime = this.pending.get(right)?.event.startAtServerMs ?? Number.MAX_SAFE_INTEGER;
      return leftTime - rightTime;
    });
    if (allowYield && this.activePreparations.size >= this.maxConcurrentPreparations) {
      const urgent = this.pending.get(this.queue[0]);
      let latest: PendingEvent | undefined;
      for (const active of this.activePreparations) {
        if (!urgent || active.abortController.signal.aborted
          || active.event.startAtServerMs <= urgent.event.startAtServerMs + 1000) continue;
        if (!latest || active.event.startAtServerMs > latest.event.startAtServerMs) latest = active;
      }
      if (latest) {
        this.yieldedPreparations.add(latest.abortController);
        latest.abortController.abort();
      }
    }
    this.pump();
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const eventId of [...this.pending.keys()]) this.cancelEvent(eventId);
    for (const eventId of [...this.scheduled.keys()]) this.cancelEvent(eventId);
    this.deferred.clear();
    this.queue = [];
    this.rememberedEventIds.clear();
    this.latestScheduleRevision.clear();
  }

  private pump(): void {
    while (!this.closed && this.activePreparations.size < this.maxConcurrentPreparations && this.queue.length > 0) {
      const eventId = this.queue.shift();
      if (!eventId) continue;
      const pending = this.pending.get(eventId);
      if (!pending) continue;
      this.activePreparations.add(pending);
      void this.prepareAndSchedule(pending).finally(() => {
        this.activePreparations.delete(pending);
        this.pump();
      });
    }
  }

  private async prepareAndSchedule(pending: PendingEvent): Promise<void> {
    const { event, abortController } = pending;
    const lead = this.preparationTimeRemaining(event);
    if (!(lead > 0)) {
      this.pending.delete(event.eventId);
      this.emit(event, 'skipped', 'asset preparation could not start before the chime deadline');
      return;
    }
    pending.attempts++;
    let prepared: TPrepared | undefined;
    try {
      prepared = await waitForAudioOperation(
        this.adapter.prepare(event, abortController.signal),
        Math.min(PREPARATION_TIMEOUT_MS, lead),
        abortController.signal,
        (lateResult) => this.adapter.release(lateResult),
      );
      if (abortController.signal.aborted || this.closed || this.pending.get(event.eventId) !== pending) {
        this.adapter.release(prepared);
        return;
      }
      if (!this.outputAvailable || !this.adapter.isOutputRunning()) {
        this.pending.delete(event.eventId);
        this.adapter.release(prepared);
        this.defer(event);
        return;
      }
      const clock = this.adapter.clock();
      if (!Number.isFinite(clock.serverNowMs) || !Number.isFinite(clock.clockOffsetMs) || !Number.isFinite(clock.manualDelayMs)
        || event.startAtServerMs - clock.serverNowMs + Math.min(0, clock.manualDelayMs) < this.minimumLeadTimeMs) {
        this.pending.delete(event.eventId);
        this.adapter.release(prepared);
        this.emit(event, 'skipped', 'asset preparation completed too late; late chime playback is suppressed');
        return;
      }
      const targetClientTimeMs = event.startAtServerMs - clock.clockOffsetMs + clock.manualDelayMs;
      const occurrence = scheduledOccurrenceMs(event);
      if (occurrence !== undefined) {
        this.recordStartedOccurrences();
        if (this.playedOccurrences.has(occurrence)) {
          this.pending.delete(event.eventId);
          this.adapter.release(prepared);
          return;
        }
      }
      const scheduled = this.adapter.schedule(event, prepared, targetClientTimeMs);
      this.pending.delete(event.eventId);
      if (!scheduled) {
        this.adapter.release(prepared);
        this.emit(event, 'failed', 'audio adapter could not reserve the prepared sound');
        return;
      }
      this.trackScheduled(event, prepared, scheduled, targetClientTimeMs);
      this.emit(event, 'scheduled');
    } catch (error) {
      if (prepared !== undefined) this.adapter.release(prepared);
      if (this.closed || this.pending.get(event.eventId) !== pending) return;
      if (!this.outputAvailable || !this.adapter.isOutputRunning()) {
        this.pending.delete(event.eventId);
        this.defer(event);
        return;
      }
      if (this.yieldedPreparations.has(abortController)) {
        pending.attempts--;
        pending.abortController = new AbortController();
        this.enqueuePreparation(event.eventId, false);
        return;
      }
      const retryable = error instanceof AudioOperationTimeout || error instanceof RetryableChimePreparationError;
      if (error instanceof AudioOperationTimeout) abortController.abort();
      const retryDelay = 250 * 2 ** Math.min(pending.attempts - 1, 3);
      const remaining = this.preparationTimeRemaining(event);
      if (retryable && pending.attempts < MAX_PREPARATION_ATTEMPTS && remaining > retryDelay) {
        pending.abortController = new AbortController();
        pending.retryTimer = window.setTimeout(() => this.enqueuePreparation(event.eventId), retryDelay);
      } else {
        this.pending.delete(event.eventId);
        if (remaining <= 0) this.emit(event, 'skipped', 'asset preparation did not finish by the chime deadline');
        else this.emit(event, 'failed', error instanceof Error ? error.message : 'chime preparation failed');
      }
    }
  }

  private preparationTimeRemaining(event: ChimeEvent): number {
    const { serverNowMs, manualDelayMs } = this.adapter.clock();
    return event.startAtServerMs - serverNowMs + Math.min(0, manualDelayMs) - this.minimumLeadTimeMs;
  }

  private trackScheduled(event: ChimeEvent, prepared: TPrepared, scheduled: ScheduledChime, targetClientTimeMs: number): void {
    this.scheduled.set(event.eventId, { event, prepared, scheduled, targetClientTimeMs });
    scheduled.onEnded?.(() => {
      const current = this.scheduled.get(event.eventId);
      if (!current || current.scheduled !== scheduled) return;
      window.clearTimeout(current.outputRecoveryTimer);
      if (scheduled.hasStarted?.()) this.recordPlayedOccurrence(event);
      this.scheduled.delete(event.eventId);
      this.adapter.release(prepared);
    });
  }

  private emit(event: ChimeEvent, status: ChimeScheduleStatus, detail?: string): void {
    this.adapter.onStatus?.(event, status, detail);
  }

  private defer(event: ChimeEvent): void {
    this.deferred.set(event.eventId, event);
    if (this.deferred.size > this.maxRememberedEvents) {
      const oldest = this.deferred.keys().next().value;
      if (oldest !== undefined) this.deferred.delete(oldest);
    }
  }

  private remember(eventId: string): void {
    this.rememberedEventIds.add(eventId);
    while (this.rememberedEventIds.size > this.maxRememberedEvents) {
      const oldest = this.rememberedEventIds.values().next().value as string | undefined;
      if (!oldest) break;
      this.rememberedEventIds.delete(oldest);
    }
  }
}
