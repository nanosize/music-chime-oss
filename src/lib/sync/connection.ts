import { SPEAKER_SYNC_PROTOCOL_VERSION, type SpeakerStatus, type SyncMessage } from './protocol';

interface ClockSample {
  rttMs: number;
  offsetMs: number;
}

export interface ClockEstimate {
  ready: boolean;
  offsetMs: number;
  rttMs: number;
  minRttMs: number;
  sampleCount: number;
  serverInstanceId: string;
  serverMonotonicOriginMs: number;
  serverWallClockOriginMs: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export class ClockFilter {
  private samples: ClockSample[] = [];
  private instanceId = '';
  private monotonicOriginMs = 0;
  private wallOriginMs = 0;
  private estimate: ClockEstimate = {
    ready: false, offsetMs: 0, rttMs: 0, minRttMs: 0, sampleCount: 0,
    serverInstanceId: '', serverMonotonicOriginMs: 0, serverWallClockOriginMs: 0,
  };

  add(t1: number, t2: number, t3: number, t4: number, serverInstanceId: string, monotonicOriginMs: number, wallOriginMs: number): ClockEstimate | null {
    const rttMs = (t4 - t1) - (t3 - t2);
    const sampleOffsetMs = ((t2 - t1) + (t3 - t4)) / 2;
    if (![t1, t2, t3, t4, rttMs, sampleOffsetMs, monotonicOriginMs, wallOriginMs].every(Number.isFinite)
      || rttMs < 0 || rttMs > 10_000 || !serverInstanceId) return null;
    if (this.instanceId && this.instanceId !== serverInstanceId) this.reset();
    this.instanceId = serverInstanceId;
    this.monotonicOriginMs = monotonicOriginMs;
    this.wallOriginMs = wallOriginMs;
    this.samples.push({ rttMs, offsetMs: sampleOffsetMs });
    // Keep the filter responsive to changes in route latency after it has settled.
    if (this.samples.length > 12) this.samples.shift();
    const candidates = [...this.samples].sort((left, right) => left.rttMs - right.rttMs);
    const selectedCount = Math.max(1, Math.ceil(candidates.length * 0.25));
    const selected = candidates.slice(0, selectedCount);
    const selectedRtts = selected.map((sample) => sample.rttMs);
    const selectedOffsets = selected.map((sample) => sample.offsetMs);
    const minRttMs = Math.min(...selectedRtts);
    const previousOffset = this.estimate.offsetMs;
    const rawOffset = median(selectedOffsets);
    const offsetMs = this.samples.length < 8 ? rawOffset : previousOffset + (rawOffset - previousOffset) * 0.25;
    this.estimate = {
      ready: this.samples.length >= 8,
      offsetMs,
      rttMs: median(selectedRtts),
      minRttMs,
      sampleCount: this.samples.length,
      serverInstanceId,
      serverMonotonicOriginMs: this.monotonicOriginMs,
      serverWallClockOriginMs: this.wallOriginMs,
    };
    return this.estimate;
  }

  get(): ClockEstimate { return this.estimate; }

  reset(): void {
    this.samples = [];
    this.instanceId = '';
    this.estimate = { ready: false, offsetMs: 0, rttMs: 0, minRttMs: 0, sampleCount: 0, serverInstanceId: '', serverMonotonicOriginMs: 0, serverWallClockOriginMs: 0 };
  }
}

interface PendingClockRequest { t1: number; timeoutId: number; }

export class SpeakerConnection {
  private socket: WebSocket | null = null;
  private reconnectTimer: number | undefined;
  private clockTimer: number | undefined;
  private reconnectAttempt = 0;
  private isStopped = false;
  private fastSamplesRemaining = 20;
  private pending = new Map<string, PendingClockRequest>();
  private filter = new ClockFilter();
  private latestEstimate = this.filter.get();

  constructor(
    private readonly role: 'host' | 'speaker',
    private readonly sessionId: string,
    private readonly deviceId: string,
    private readonly onMessage: (message: SyncMessage) => void,
    private readonly onStatus: (status: SpeakerStatus, reason?: string) => void,
    private readonly onClock: (estimate: ClockEstimate) => void,
  ) {}

  connect(): void {
    if (this.isStopped || this.socket) return;
    this.onStatus(this.reconnectAttempt ? 'reconnecting' : 'connecting');
    const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = new URL(`${scheme}//${window.location.host}/ws/speaker-sync`);
    url.searchParams.set('sessionId', this.sessionId);
    url.searchParams.set('role', this.role);
    if (this.role === 'speaker') url.searchParams.set('deviceId', this.deviceId);
    const socket = new WebSocket(url.toString(), ['music-chime.v1']);
    this.socket = socket;
    socket.addEventListener('open', () => {
      if (this.socket !== socket) return;
      this.reconnectAttempt = 0;
      this.filter.reset();
      this.latestEstimate = this.filter.get();
      this.onClock(this.latestEstimate);
      this.fastSamplesRemaining = 20;
      this.onStatus('connected');
      this.startClockSync();
    });
    socket.addEventListener('message', (event) => {
      if (this.socket !== socket || typeof event.data !== 'string') return;
      let message: SyncMessage;
      try {
        message = JSON.parse(event.data) as SyncMessage;
      } catch {
        return;
      }
      if (message.version !== SPEAKER_SYNC_PROTOCOL_VERSION || typeof message.type !== 'string') return;
      if (message.type === 'clock.response') {
        this.handleClockResponse(message);
        return;
      }
      if (message.type === 'session.ended') {
        this.isStopped = true;
        this.stopTimers();
        this.onStatus('ended', String(message.reason ?? 'Session ended'));
      }
      this.onMessage(message);
    });
    socket.addEventListener('error', () => this.onStatus('error', 'WebSocket connection failed'));
    socket.addEventListener('close', (event) => {
      if (this.socket === socket) this.socket = null;
      this.stopClockTimer();
      this.clearPending();
      if (this.isStopped) return;
      this.onStatus('reconnecting', event.reason || 'Connection closed');
      const baseDelay = Math.min(10_000, 500 * 2 ** Math.min(this.reconnectAttempt, 5));
      const delay = Math.round(baseDelay * (0.8 + Math.random() * 0.4));
      this.reconnectAttempt += 1;
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = undefined;
        this.connect();
      }, delay);
    });
  }

  send(type: string, payload: Record<string, unknown> = {}): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify({ version: SPEAKER_SYNC_PROTOCOL_VERSION, type, payload }));
    return true;
  }

  getClockEstimate(): ClockEstimate { return this.latestEstimate; }

  close(): void {
    this.isStopped = true;
    this.stopTimers();
    this.clearPending();
    try { this.socket?.close(1000, 'client-disconnect'); } catch { /* already closed */ }
    this.socket = null;
  }

  private startClockSync(): void {
    this.stopClockTimer();
    const tick = () => {
      this.requestClockSample();
      const delay = this.fastSamplesRemaining > 0 ? 100 : 2000;
      if (this.fastSamplesRemaining > 0) this.fastSamplesRemaining -= 1;
      this.clockTimer = window.setTimeout(tick, delay);
    };
    tick();
  }

  private requestClockSample(): void {
    if (this.socket?.readyState !== WebSocket.OPEN || this.pending.size >= 3) return;
    const requestId = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
    const t1 = performance.now();
    const timeoutId = window.setTimeout(() => this.pending.delete(requestId), 2500);
    this.pending.set(requestId, { t1, timeoutId });
    this.send('clock.request', { requestId, t1 });
  }

  private handleClockResponse(message: SyncMessage): void {
    const payload = message.payload as Record<string, unknown> | undefined;
    if (!payload || typeof payload.requestId !== 'string') return;
    const pending = this.pending.get(payload.requestId);
    if (!pending) return;
    window.clearTimeout(pending.timeoutId);
    this.pending.delete(payload.requestId);
    const t4 = performance.now();
    const estimate = this.filter.add(
      pending.t1,
      Number(payload.t2),
      Number(payload.t3),
      t4,
      String(payload.serverInstanceId ?? ''),
      Number(payload.serverMonotonicOriginMs),
      Number(payload.serverWallClockOriginMs),
    );
    if (!estimate) return;
    this.latestEstimate = estimate;
    this.onClock(estimate);
  }

  private stopClockTimer(): void {
    if (this.clockTimer !== undefined) window.clearTimeout(this.clockTimer);
    this.clockTimer = undefined;
  }

  private stopTimers(): void {
    this.stopClockTimer();
    if (this.reconnectTimer !== undefined) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private clearPending(): void {
    for (const pending of this.pending.values()) window.clearTimeout(pending.timeoutId);
    this.pending.clear();
  }
}
