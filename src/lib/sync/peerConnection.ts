import { ClockFilter, type ClockEstimate } from './connection';
import { isChimeEvent, scheduledOccurrenceMs, type ChimeEvent, type ScheduledChime } from './chimeScheduler';
import { RelayChannel } from './relayChannel';
import { isSyncUnavailable, SPEAKER_SYNC_PROTOCOL_VERSION, SPEAKER_SYNC_UNAVAILABLE, SYNC_CHIME_MIN_LEAD_MS, type SpeakerStatus, type SyncMessage } from './protocol';

const SIGNAL_PROTOCOL = 'music-chime.v1';
const DATA_CHANNEL_LABEL = 'music-chime.v1';
const MAX_PEERS = 10;
const MAX_JSON_BYTES = 16 * 1024;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_ASSET_BYTES = 256 * 1024 * 1024;
// Keep room for the binary frame header under Safari's conservative SCTP limits.
const ASSET_CHUNK_BYTES = 8 * 1024;
const BUFFERED_LOW_BYTES = 256 * 1024;
const BUFFERED_HIGH_BYTES = 512 * 1024;
const ASSET_TRANSFER_TIMEOUT_MS = 90_000;
const SIGNAL_OPEN_TIMEOUT_MS = 10_000;
const HOST_OFFER_TIMEOUT_MS = 10_000;
const LAN_GATHERING_BUDGET_MS = 1_500;
const LAN_STATS_DELAY_MS = 2_000;
const INITIAL_CLOCK_SYNC_TIMEOUT_MS = 15_000;
const RELAY_CLOCK_INTERVAL_MS = 15_000;
const RELAY_CLOCK_STALE_MS = 3 * RELAY_CLOCK_INTERVAL_MS;
const RELAY_CLOCK_PROBE_INTERVAL_MS = 3000;
const RELAY_CLOCK_PROBE_LIMIT = 3;
// Leave room for ten speakers under the relay's 600 messages/minute host limit.
const PLAYBACK_CLOCK_INTERVAL_MS = 1600;
const SYNC_OUTPUT_LEASE_MS = 4000;
const OFFLINE_SYNC_STOPPED = 'オフラインのため同期再生を停止しました。';
const WAITING_FOR_HOST = '親機からの接続を待っています。親機のページを開き、スピーカー連携が有効か確認してください。';
const SIGNAL_OPEN_FAILED = '連携サーバーとの接続がタイムアウトしました。ネットワークを確認してください。';
const HOST_OFFER_FAILED = '連携サーバーには接続しましたが、親機から応答がありません。親機のページを開いたままにしてください。';
const LAN_CONNECTION_FAILED = '端末同士の直接接続ができません。同じWi-Fiに接続し、端末間通信が許可されているか確認してください。';
const WEBRTC_UNAVAILABLE = 'このブラウザーで端末間の直接接続を開始できませんでした。ページを開き直してください。';
const INITIAL_CLOCK_SYNC_FAILED = '直接接続はできましたが、親機との時計合わせが応答しません。接続し直しています。';
const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{40,64}$/;
const HASH_PATTERN = /^[A-Za-z0-9_-]{40,64}$/;

type PeerSignal =
  | { type: 'offer' | 'answer'; description: RTCSessionDescriptionInit }
  | { type: 'candidate'; candidate: RTCIceCandidateInit };

export interface PeerEncryptedAsset {
  assetId: string;
  keyId: string;
  iv: string;
  size: number;
  ciphertextHash: string;
  ciphertext: ArrayBuffer;
}

export interface ReceivedPeerAsset {
  descriptor: Omit<PeerEncryptedAsset, 'ciphertext'>;
  ciphertext: ArrayBuffer;
}

interface PendingClockRequest { t1: number; timeoutId: number; }
interface AssetAcknowledgement { resolve: () => void; reject: (error: Error) => void; timeoutId: number; }
class AssetRejectedError extends Error {}
interface AssetWaiter {
  resolve: (asset: ReceivedPeerAsset) => void;
  reject: (error: Error) => void;
  timeoutId: number;
  signal?: AbortSignal;
  abortHandler?: () => void;
}
interface IncomingAssetTransfer {
  transferId: string;
  descriptor: ReceivedPeerAsset['descriptor'];
  chunkSize: number;
  chunkCount: number;
  nextChunk: number;
  receivedBytes: number;
  chunks: Uint8Array[];
}
type SyncChannel = RTCDataChannel | RelayChannel;
interface PeerState {
  deviceId: string;
  pc: RTCPeerConnection | null;
  channel: SyncChannel | null;
  remoteDescriptionReady: boolean;
  pendingRemoteCandidates: RTCIceCandidateInit[];
  pendingLocalCandidates: RTCIceCandidateInit[];
  canSendLocalCandidates: boolean;
  localGatheringNotified: boolean;
  localCandidateCount: number;
  remoteCandidateCount: number;
  rejectedCandidateCount: number;
  inlineRemoteCandidateCount: number;
  localCandidateKinds: Map<string, number>;
  remoteCandidateKinds: Map<string, number>;
  assetSendQueue: Promise<void>;
  assetDeliveries: Map<string, Promise<void>>;
  sentAssetIds: Set<string>;
  acknowledgements: Map<string, AssetAcknowledgement>;
  incomingTransfers: Map<string, IncomingAssetTransfer>;
  disconnectTimer?: number;
  diagnosticTimer?: number;
  openTimer?: number;
  clockSyncTimer?: number;
  stableTimer?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  const [first, second] = parts.map(Number);
  return first === 10 || first === 127 || first === 169 && second === 254
    || first === 172 && second >= 16 && second <= 31
    || first === 192 && second === 168;
}

function isLanCandidate(value: RTCIceCandidateInit | RTCIceCandidate): boolean {
  const candidate = typeof value.candidate === 'string' ? value.candidate.trim() : '';
  if (!candidate) return false;
  const fields = candidate.split(/\s+/);
  const typeIndex = fields.indexOf('typ');
  if (typeIndex < 0 || fields[typeIndex + 1] !== 'host' || fields.length < 8) return false;
  const address = fields[4]?.replace(/^\[|\]$/g, '').replace(/%[\w.-]+$/, '').toLowerCase();
  if (!address) return false;
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.local\.?$/.test(address)) return true;
  if (isPrivateIpv4(address)) return true;
  if (!address.includes(':')) return false;
  if (address === '::1' || /^(?:fc|fd)/.test(address) || /^fe[89ab]/.test(address)) return true;
  const mappedIpv4 = address.match(/::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  return Boolean(mappedIpv4 && isPrivateIpv4(mappedIpv4[1]));
}

function filterLanCandidates(description: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
  if (typeof description.sdp !== 'string') return description;
  const sdp = description.sdp.split(/\r?\n/)
    .filter((line) => !line.startsWith('a=candidate:') || isLanCandidate({ candidate: line.slice(2) }))
    .join('\r\n');
  return { type: description.type, sdp };
}

function descriptionCandidates(sdp: string | undefined): Set<string> {
  return new Set(sdp?.match(/^a=candidate:[^\r\n]*/gm)?.map((line) => line.slice(2)));
}

function countCandidateKind(kinds: Map<string, number>, candidate: string): void {
  const fields = candidate.trim().split(/\s+/);
  const address = fields[4]?.toLowerCase().replace(/\.$/, '') ?? '';
  const family = address.endsWith('.local') ? 'mDNS' : address.includes(':') ? 'IPv6' : 'IPv4';
  const transport = fields[2]?.toLowerCase() === 'udp' ? 'UDP' : fields[2]?.toLowerCase() === 'tcp' ? 'TCP' : 'その他';
  const kind = `${family}/${transport}`;
  kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
}

function describeCandidateKinds(kinds: Map<string, number>): string {
  return [...kinds].map(([kind, count]) => `${kind} ${count}件`).join('・') || '0件';
}

function waitForLanCandidates(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      window.clearTimeout(timeout);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timeout = window.setTimeout(finish, LAN_GATHERING_BUDGET_MS);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

function randomId(): string {
  return crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function localClockEstimate(instanceId: string): ClockEstimate {
  return {
    ready: true,
    offsetMs: 0,
    rttMs: 0,
    minRttMs: 0,
    sampleCount: 8,
    serverInstanceId: instanceId,
    serverMonotonicOriginMs: 0,
    serverWallClockOriginMs: performance.timeOrigin,
  };
}

function normalizeMessage(message: Record<string, unknown>, deviceId?: string): SyncMessage {
  const payload = isRecord(message.payload) ? message.payload : {};
  const normalized: Record<string, unknown> = { ...message, ...payload };
  normalized.version = SPEAKER_SYNC_PROTOCOL_VERSION;
  normalized.type = String(message.type ?? '');
  if (message.payload !== undefined) normalized.payload = message.payload;
  if (deviceId) normalized.deviceId = deviceId;
  return normalized as SyncMessage;
}

function bytesToBase64Url(bytes: ArrayBuffer): string {
  const binary = Array.from(new Uint8Array(bytes), (value) => String.fromCharCode(value)).join('');
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function encodeAssetChunk(transferId: string, assetId: string, index: number, chunk: Uint8Array): ArrayBuffer {
  const header = new TextEncoder().encode(JSON.stringify({ v: 1, type: 'asset.chunk', transferId, assetId, index }));
  if (header.byteLength > 0xffff) throw new Error('音源チャンクのヘッダーが大きすぎます');
  const frame = new Uint8Array(2 + header.byteLength + chunk.byteLength);
  new DataView(frame.buffer).setUint16(0, header.byteLength, false);
  frame.set(header, 2);
  frame.set(chunk, 2 + header.byteLength);
  return frame.buffer;
}

function decodeAssetChunk(frame: ArrayBuffer): { header: Record<string, unknown>; chunk: Uint8Array } | null {
  if (frame.byteLength < 3) return null;
  const headerLength = new DataView(frame).getUint16(0, false);
  if (headerLength < 2 || headerLength > 2048 || frame.byteLength <= 2 + headerLength) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(frame, 2, headerLength))) as unknown;
    if (!isRecord(header)) return null;
    return { header, chunk: new Uint8Array(frame, 2 + headerLength) };
  } catch {
    return null;
  }
}

export class PeerSpeakerConnection {
  private signalSocket: WebSocket | null = null;
  private reconnectTimer: number | undefined;
  private signalOpenTimer: number | undefined;
  private signalRetryDetail: string | undefined;
  private ticketRequest: AbortController | undefined;
  private hasEstablishedSignaling = false;
  private useSignalingTicket = false;
  private supportsSignalingTicket = true;
  private hostOfferTimer: number | undefined;
  private clockTimer: number | undefined;
  private reconnectAttempt = 0;
  private isStopped = false;
  private relay = false;
  private publicAssetsOnly = false;
  private fastSamplesRemaining = 20;
  private lastClockResponseAt = 0;
  private relayClockProbeCount = 0;
  private lastRelayClockProbeAt = 0;
  private readonly remoteChimes = new Map<string, ChimeEvent & { playback?: ScheduledChime }>();
  private playbackWatchStartedAt: number | undefined;
  private pendingClock = new Map<string, PendingClockRequest>();
  private clockFilter = new ClockFilter();
  private latestEstimate: ClockEstimate;
  private readonly clockInstanceId = randomId();
  private readonly peers = new Map<string, PeerState>();
  private readonly peerRecoveryTimers = new Map<string, number>();
  private readonly peerRecoveryAttempts = new Map<string, number>();
  private readonly cachedAssets = new Map<string, PeerEncryptedAsset>();
  private cachedAssetBytes = 0;
  private readonly receivedAssets = new Map<string, ReceivedPeerAsset>();
  private readonly assetWaiters = new Map<string, Set<AssetWaiter>>();
  private receivedAssetBytes = 0;
  private volumeRetry?: number;
  private readonly futureChimes = new Map<string, Record<string, unknown>>();
  private signalQueue: Array<{ targetDeviceId: string; signal: PeerSignal }> = [];

  constructor(
    private readonly role: 'host' | 'speaker',
    private readonly sessionId: string,
    private readonly deviceId: string,
    private readonly onMessage: (message: SyncMessage) => void,
    private readonly onStatus: (status: SpeakerStatus, reason?: string) => void,
    private readonly onClock: (estimate: ClockEstimate) => void,
    private readonly reportDiagnostic?: (message: string) => void,
    private readonly validateReceivedAsset?: (asset: ReceivedPeerAsset) => Promise<void>,
  ) {
    this.latestEstimate = role === 'host'
      ? localClockEstimate(this.clockInstanceId)
      : this.clockFilter.get();
  }

  connect(): void {
    if (this.isStopped || this.signalSocket || this.ticketRequest) return;
    window.addEventListener('offline', this.handleBrowserOffline);
    window.addEventListener('online', this.handleBrowserOnline);
    if (!navigator.onLine) {
      this.onStatus('reconnecting', OFFLINE_SYNC_STOPPED);
      return;
    }
    if (!this.reconnectAttempt && !this.hasOpenDirectPeer()) this.onStatus('connecting');
    if (this.useSignalingTicket && this.supportsSignalingTicket) void this.connectWithTicket();
    else this.openSignaling();
  }

  private readonly handleBrowserOffline = (): void => {
    if (this.isStopped) return;
    this.reportDiagnostic?.('ネットワーク › オフライン。子機の再生を停止');
    window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.ticketRequest?.abort();
    const socket = this.signalSocket;
    this.signalSocket = null;
    this.clearSignalingState();
    socket?.close();
    this.onStatus('reconnecting', OFFLINE_SYNC_STOPPED);
  };

  private readonly handleBrowserOnline = (): void => {
    this.reconnectAttempt = 0;
    this.connect();
  };

  private async connectWithTicket(): Promise<void> {
    const controller = new AbortController();
    this.ticketRequest = controller;
    const timeout = window.setTimeout(() => controller.abort(), SIGNAL_OPEN_TIMEOUT_MS);
    let ticket: string | undefined;
    this.reportDiagnostic?.('HTTPS › 再接続用の接続券を要求');
    try {
      const response = await fetch('/api/speaker-sync/reconnect', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ role: this.role, sessionId: this.sessionId, deviceId: this.deviceId, webSocketTicket: true }),
        signal: controller.signal,
      });
      if (this.isStopped) return;
      this.reportDiagnostic?.(`HTTPS › 接続券の応答 HTTP ${response.status}`);
      if (isSyncUnavailable(response.status)) {
        this.pauseReconnect();
        return;
      }
      if (response.status === 410) {
        this.handleSignalMessage({ type: 'session.ended', reason: 'ペアリングが失効しました。' });
        return;
      }
      if (response.ok) {
        const result: unknown = await response.json();
        if (isRecord(result) && /^[A-Za-z0-9_-]{43}$/.test(String(result.webSocketTicket ?? ''))) {
          ticket = String(result.webSocketTicket);
        } else {
          this.reportDiagnostic?.('HTTPS › サーバーが接続券を返しませんでした');
          this.supportsSignalingTicket = false;
        }
      }
    } catch {
      if (!this.isStopped) this.reportDiagnostic?.(controller.signal.aborted
        ? 'HTTPS › 接続券の要求がタイムアウト'
        : 'HTTPS › 接続券の応答を取得できませんでした');
    } finally {
      window.clearTimeout(timeout);
      this.ticketRequest = undefined;
    }
    if (!this.isStopped && navigator.onLine) this.openSignaling(ticket);
  }

  private clearSignalingState(preserveDirectPeers = false): void {
    window.clearTimeout(this.signalOpenTimer);
    this.clearHostOfferTimer();
    this.signalQueue = [];
    if (preserveDirectPeers) {
      for (const peer of this.peers.values()) {
        if (!peer.pc || peer.channel?.readyState !== 'open') this.closePeer(peer.deviceId, 'signaling-disconnected');
      }
    } else {
      this.stopClockTimer();
      this.clearPendingClock();
      this.closePeers();
    }
  }

  private hasOpenDirectPeer(): boolean {
    return !this.relay && [...this.peers.values()].some((peer) => peer.pc && peer.channel?.readyState === 'open');
  }

  private pauseReconnect(): void {
    this.reconnectAttempt = 0;
    this.onStatus('error', SPEAKER_SYNC_UNAVAILABLE);
  }

  private openSignaling(ticket?: string): void {
    const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = new URL(`${scheme}//${window.location.host}/ws/speaker-sync`);
    url.searchParams.set('sessionId', this.sessionId);
    url.searchParams.set('role', this.role);
    if (this.role === 'speaker') {
      url.searchParams.set('deviceId', this.deviceId);
      if (this.hasOpenDirectPeer()) url.searchParams.set('resumeDirect', '1');
    } else if (!this.hasEstablishedSignaling) url.searchParams.set('preserveHost', '1');
    const protocols = ticket ? [SIGNAL_PROTOCOL, `ticket.${ticket}`] : [SIGNAL_PROTOCOL];
    this.reportDiagnostic?.(`WebSocket › 接続を開始（${ticket ? '接続券' : 'Cookie'}）`);
    const socket = new WebSocket(url.toString(), protocols);
    this.signalSocket = socket;
    let opened = false;
    const disconnect = (event?: CloseEvent) => {
      if (this.signalSocket !== socket || this.isStopped) return;
      this.signalSocket = null;
      const retryDetail = this.signalRetryDetail;
      this.signalRetryDetail = undefined;
      if (event) this.reportDiagnostic?.(`WebSocket › ${opened ? '接続後に切断' : '接続確立前に切断'} コード ${event.code}`);
      if (event?.code === 4001) {
        this.handleSignalMessage({ type: 'session.ended', reason: event.reason || 'ペアリングが失効しました。' });
        return;
      }
      if (event?.code === 4002) {
        this.close();
        this.onStatus('error', '別のタブで接続が開かれました。このタブで使うには再接続してください。');
        return;
      }
      const directPeerStillOpen = navigator.onLine && this.hasOpenDirectPeer();
      this.clearSignalingState(directPeerStillOpen);
      if (!navigator.onLine) {
        this.onStatus('reconnecting', OFFLINE_SYNC_STOPPED);
        return;
      }
      if (!opened && (event?.code === 1006 || retryDetail === SIGNAL_OPEN_FAILED)) this.useSignalingTicket = true;
      const code = event?.code ?? 1006;
      const closeDetail = event?.reason ? `${event.reason} (${code})` : `WebSocket close ${code}`;
      const failure = opened ? '連携サーバーとの接続が切れました' : '連携サーバーとのWebSocket接続を開始できませんでした';
      if (directPeerStillOpen) this.reportDiagnostic?.('LAN › 接続済みの子機との直接通信を継続');
      else this.onStatus('reconnecting', retryDetail ?? `${failure}（${closeDetail}）。再接続しています。`);
      const rateLimited = code === 1013 && event?.reason === 'sync-rate-limit';
      const baseDelay = rateLimited ? 60_000 : Math.min(30_000, (code === 1013 ? 3000 : 500) * 2 ** Math.min(this.reconnectAttempt, 6));
      this.reconnectAttempt += 1;
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = undefined;
        this.connect();
      }, Math.round(baseDelay * (rateLimited ? 1 + Math.random() * 0.1 : 0.8 + Math.random() * 0.4)));
    };
    this.signalOpenTimer = window.setTimeout(() => {
      if (this.signalSocket !== socket || socket.readyState !== WebSocket.CONNECTING) return;
      this.signalRetryDetail = SIGNAL_OPEN_FAILED;
      this.reportDiagnostic?.('WebSocket › 接続開始から10秒以内に応答なし');
      disconnect();
      socket.close();
    }, SIGNAL_OPEN_TIMEOUT_MS);
    socket.addEventListener('open', () => {
      if (this.signalSocket !== socket) return;
      opened = true;
      this.reportDiagnostic?.('WebSocket › 接続確立');
      this.useSignalingTicket = Boolean(ticket);
      window.clearTimeout(this.signalOpenTimer);
      this.flushSignals();
      if (this.role === 'speaker' && !this.hasOpenDirectPeer()) {
        this.hostOfferTimer = window.setTimeout(() => {
          this.hostOfferTimer = undefined;
          this.signalRetryDetail = HOST_OFFER_FAILED;
          this.reportDiagnostic?.('親機 › WebSocket接続後10秒以内に接続提案なし');
          disconnect();
          socket.close(4000, 'host-offer-timeout');
        }, HOST_OFFER_TIMEOUT_MS);
      }
    });
    socket.addEventListener('message', (event) => {
      if (this.signalSocket !== socket || typeof event.data !== 'string' || event.data.length > MAX_JSON_BYTES) return;
      let message: unknown;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!isRecord(message) || message.version !== SPEAKER_SYNC_PROTOCOL_VERSION || typeof message.type !== 'string') return;
      this.handleSignalMessage(message);
    });
    socket.addEventListener('error', () => {
      if (this.signalSocket === socket && !this.isStopped && !this.signalRetryDetail) {
        this.reportDiagnostic?.('WebSocket › ブラウザーが通信エラーを検出');
        if (!this.hasOpenDirectPeer()) this.onStatus('reconnecting', '連携サーバーとの接続が切れました。再接続しています。');
      }
    });
    socket.addEventListener('close', disconnect);
  }

  send(type: string, payload: Record<string, unknown> = {}): boolean {
    if (this.isStopped) return false;
    if (this.role === 'host') {
      if (type === 'calibration.probe') {
        const peer = this.peers.get(String(payload.deviceId));
        return !!peer && this.sendToPeer(peer, type, payload);
      }
      if (type === 'chime.schedule') {
        const event = { ...payload };
        if (typeof event.scheduleId === 'string') {
          this.futureChimes.set(event.scheduleId, event);
          if (this.futureChimes.size > 128) {
            const oldest = [...this.futureChimes.entries()]
              .sort((left, right) => Number(left[1].startAtServerMs) - Number(right[1].startAtServerMs))[0];
            if (oldest) this.futureChimes.delete(oldest[0]);
          }
        }
        const recipients = [...this.peers.values()].filter((peer) => peer.channel?.readyState === 'open');
        const delivered = [];
        for (const peer of recipients) {
          delivered.push(this.sendToPeer(peer, 'chime.schedule', { event }));
          if (typeof event.assetId === 'string' && !peer.sentAssetIds.has(event.assetId)) {
            const asset = this.cachedAssets.get(event.assetId);
            if (asset && peer.channel?.readyState === 'open') this.queueAssetForSpeaker(peer, asset);
          }
        }
        if (typeof event.scheduleId === 'string' && event.scheduleId.startsWith('preview:')) {
          return delivered.length > 0 && delivered.every(Boolean);
        }
        return this.hasOpenPeer() || this.signalSocket?.readyState === WebSocket.OPEN;
      }
      if (type === 'chime.cancel') {
        if (typeof payload.scheduleId === 'string') this.futureChimes.delete(payload.scheduleId);
        this.broadcast('chime.cancel', payload);
        return this.hasOpenPeer() || this.signalSocket?.readyState === WebSocket.OPEN;
      }
      this.broadcast(type, payload);
      return this.hasOpenPeer() || this.signalSocket?.readyState === WebSocket.OPEN;
    }

    const peer = this.peers.get('host');
    if (!peer || peer.channel?.readyState !== 'open') return false;
    if (type === 'clock.response' || type.startsWith('asset.')) return false;
    return this.sendWire(peer.channel, type, payload);
  }

  getClockEstimate(): ClockEstimate { return this.latestEstimate; }

  requestFreshClock(): void {
    if (!this.isStopped && this.role === 'speaker' && navigator.onLine && this.hasOpenPeer()) this.startClockSync();
  }

  getSyncOutputDuration(): number {
    if (!this.latestEstimate.ready || !navigator.onLine) return 0;
    return Math.max(0, SYNC_OUTPUT_LEASE_MS - (performance.now() - this.lastClockResponseAt));
  }

  trackChimePlayback(event: ChimeEvent, playback: ScheduledChime): () => void {
    // The audio clock can lag behind the host clock during an interruption.
    // Until the source finishes, keep checking the link even if its nominal end has passed.
    this.remoteChimes.set(event.eventId, { ...event, playback });
    return () => {
      if (this.remoteChimes.get(event.eventId)?.playback === playback) this.remoteChimes.delete(event.eventId);
    };
  }

  getAsset(assetId: string): ReceivedPeerAsset | null {
    const asset = this.receivedAssets.get(assetId);
    if (!asset) return null;
    this.receivedAssets.delete(assetId);
    this.receivedAssets.set(assetId, asset);
    return asset;
  }

  waitForAsset(assetId: string, signal?: AbortSignal): Promise<ReceivedPeerAsset> {
    const asset = this.getAsset(assetId);
    if (asset) return Promise.resolve(asset);
    if (!ASSET_ID_PATTERN.test(assetId)) return Promise.reject(new Error('音源IDが不正です'));
    if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    return new Promise((resolve, reject) => {
      const waiter: AssetWaiter = {
        resolve,
        reject,
        timeoutId: window.setTimeout(() => {
          this.removeAssetWaiter(assetId, waiter);
          reject(new Error('親機から音源を受信できませんでした'));
        }, ASSET_TRANSFER_TIMEOUT_MS),
        signal,
      };
      if (signal) {
        waiter.abortHandler = () => {
          this.removeAssetWaiter(assetId, waiter);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        signal.addEventListener('abort', waiter.abortHandler, { once: true });
      }
      let waiters = this.assetWaiters.get(assetId);
      if (!waiters) {
        waiters = new Set();
        this.assetWaiters.set(assetId, waiters);
      }
      waiters.add(waiter);
    });
  }

  sendAsset(asset: PeerEncryptedAsset): void {
    if (this.publicAssetsOnly) throw new Error('追加音源はこの端末でのみ再生できます。');
    this.validateAsset(asset);
    if (this.role !== 'host') throw new Error('音源を送信できるのは親機だけです');
    let cached = this.cachedAssets.get(asset.assetId);
    if (!cached) {
      const now = performance.now();
      for (const [assetId, entry] of this.cachedAssets) {
        if (this.cachedAssetBytes + asset.size <= MAX_CACHED_ASSET_BYTES) break;
        if (this.assetDeadline(assetId, now) < Infinity
          || [...this.peers.values()].some((peer) => peer.assetDeliveries.has(assetId))) continue;
        this.cachedAssets.delete(assetId);
        this.cachedAssetBytes -= entry.size;
        for (const peer of this.peers.values()) peer.sentAssetIds.delete(assetId);
      }
      if (this.cachedAssetBytes + asset.size > MAX_CACHED_ASSET_BYTES) throw new Error('セッション内の暗号化音源が上限を超えました');
      cached = { ...asset, ciphertext: asset.ciphertext.slice(0) };
      this.cachedAssetBytes += cached.size;
    }
    this.cachedAssets.delete(asset.assetId);
    this.cachedAssets.set(asset.assetId, cached);
    for (const peer of this.peers.values()) {
      if (peer.channel?.readyState === 'open') this.queueAssetForSpeaker(peer, cached);
    }
  }

  isAssetCached(assetId: string): boolean {
    const cached = this.cachedAssets.get(assetId);
    if (!cached) return false;
    this.cachedAssets.delete(assetId);
    this.cachedAssets.set(assetId, cached);
    return true;
  }

  async waitForAssetDelivery(assetId: string): Promise<void> {
    const cached = this.cachedAssets.get(assetId);
    if (!cached) throw new Error('音源を準備し直してください');
    const recipients = [...this.peers.values()].filter(peer => peer.channel?.readyState === 'open');
    let timeout: number | undefined;
    try {
      await Promise.race([
        Promise.all(recipients.map((peer) => this.enqueueAsset(peer, cached))),
        new Promise<never>((_, reject) => {
          timeout = window.setTimeout(() => reject(new Error('子機への音源転送が間に合いませんでした')), 15_000);
        }),
      ]);
      for (const peer of recipients) {
        if (this.peers.get(peer.deviceId) !== peer || !peer.sentAssetIds.has(assetId)) {
          throw new Error('音源を受信していない子機があります。接続を確認して再試聴してください。');
        }
      }
    } finally {
      window.clearTimeout(timeout);
    }
  }

  close(): void {
    this.isStopped = true;
    window.clearTimeout(this.volumeRetry);
    window.removeEventListener('offline', this.handleBrowserOffline);
    window.removeEventListener('online', this.handleBrowserOnline);
    this.ticketRequest?.abort();
    window.clearTimeout(this.signalOpenTimer);
    this.clearHostOfferTimer();
    this.stopClockTimer();
    this.clearPendingClock();
    if (this.reconnectTimer !== undefined) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    try { this.signalSocket?.close(1000, 'client-disconnect'); } catch { /* already closed */ }
    this.signalSocket = null;
    this.closePeers();
    for (const timer of this.peerRecoveryTimers.values()) window.clearTimeout(timer);
    this.peerRecoveryTimers.clear();
    this.peerRecoveryAttempts.clear();
    this.cachedAssets.clear();
    this.cachedAssetBytes = 0;
    this.receivedAssets.clear();
    this.receivedAssetBytes = 0;
    this.rejectAllAssetWaiters(new Error('P2P接続を終了しました'));
    this.futureChimes.clear();
  }

  private clearHostOfferTimer(): void {
    window.clearTimeout(this.hostOfferTimer);
    this.hostOfferTimer = undefined;
  }

  private handleSignalMessage(message: Record<string, unknown>): void {
    if (message.type === 'session.hello') {
      this.hasEstablishedSignaling = true;
      this.relay = message.relay === true;
      this.publicAssetsOnly = message.publicAssetsOnly === true;
      this.reportDiagnostic?.(`連携サーバー › 認証済み（${this.relay ? 'WebSocket中継' : 'LAN直結'}）`);
      if (this.hasOpenDirectPeer()) this.reconnectAttempt = 0;
    }
    if (this.role === 'speaker' && message.type === 'peer.waiting') {
      this.clearHostOfferTimer();
      this.reconnectAttempt = 0;
      this.reportDiagnostic?.('親機 › 連携サーバーに未接続');
      if (!this.hasOpenDirectPeer()) this.onStatus('reconnecting', WAITING_FOR_HOST);
      return;
    }
    if (this.relay && message.type === 'relay.hostOffline' && this.role === 'speaker') {
      this.reportDiagnostic?.('親機 › 連携サーバーに未接続');
      this.clearHostOfferTimer();
      this.closePeer('host', 'host-disconnected');
      this.onStatus('reconnecting', WAITING_FOR_HOST);
      return;
    }
    if (this.relay && message.type === 'relay.open' && this.role === 'speaker' && message.deviceId === 'host') {
      this.clearHostOfferTimer();
      this.closePeer('host', 'host-reconnected');
      this.openRelayPeer('host');
      return;
    }
    if (this.relay && message.type === 'relay.frame' && typeof message.deviceId === 'string'
      && typeof message.data === 'string' && typeof message.binary === 'boolean') {
      const channel = this.peers.get(message.deviceId)?.channel;
      if (channel instanceof RelayChannel) channel.receive(message.data, message.binary);
      return;
    }
    if (this.relay && message.type === 'relay.sendFailed' && typeof message.deviceId === 'string') {
      const peer = this.peers.get(message.deviceId);
      if (peer?.channel instanceof RelayChannel) {
        this.recoverPeer(peer, 'relay-delivery-failed', '中継先への送信に失敗しました。再接続しています');
      }
      return;
    }
    if (message.type === 'session.ended') {
      this.reportDiagnostic?.('連携サーバー › セッション終了');
      this.isStopped = true;
      window.clearTimeout(this.volumeRetry);
      this.clearHostOfferTimer();
      this.stopClockTimer();
      this.clearPendingClock();
      this.closePeers();
      for (const timer of this.peerRecoveryTimers.values()) window.clearTimeout(timer);
      this.peerRecoveryTimers.clear();
      this.peerRecoveryAttempts.clear();
      this.onStatus('ended', String(message.reason ?? 'セッションが終了しました'));
      this.onMessage(message as SyncMessage);
      return;
    }
    if (message.type === 'rtc.signal.error') this.reportDiagnostic?.('連携サーバー › 相手へ接続情報を送れませんでした');
    if (this.role === 'host' && (message.type === 'peer.ready' || message.type === 'device.connected')
      && typeof message.deviceId === 'string') {
      if (message.type === 'device.connected' && (this.relay || message.freshConnection === true)) {
        this.closePeer(message.deviceId, 'speaker-reconnected');
      }
      if (!this.peers.has(message.deviceId)) void this.createHostPeer(message.deviceId);
      return;
    }
    if (message.type === 'rtc.signal' && isRecord(message.signal)) {
      const sender = this.role === 'host' ? String(message.deviceId ?? '') : 'host';
      if (!sender) return;
      if (this.role === 'speaker' && message.signal.type === 'offer') {
        const previous = this.peers.get('host');
        const replacingUnconnectedPeer = previous?.pc && previous.channel?.readyState !== 'open';
        if (replacingUnconnectedPeer) {
          this.reportDiagnostic?.(`LAN › 親機が未接続の試行を更新（${this.describeLanCandidates(previous)}）`);
        }
        this.reportDiagnostic?.('親機 › 接続提案を受信');
        this.clearHostOfferTimer();
        this.closePeer('host', 'host-reconnected');
        this.onStatus('lan-connecting', replacingUnconnectedPeer ? LAN_CONNECTION_FAILED : undefined);
      }
      void this.handlePeerSignal(sender, message.signal);
      return;
    }
    if (this.role === 'host' && message.type === 'session.snapshot') {
      this.reconnectAttempt = 0;
      const connectedDevices = Array.isArray(message.devices) ? message.devices : [];
      message.devices = connectedDevices.map((item) => isRecord(item)
        ? { ...item, connected: this.peers.get(String(item.deviceId))?.channel?.readyState === 'open' } : item);
      this.onMessage(message as SyncMessage);
      this.latestEstimate = localClockEstimate(this.clockInstanceId);
      this.onClock(this.latestEstimate);
      this.onStatus('connected');
      for (const item of connectedDevices) {
        if (isRecord(item) && item.connected === true && typeof item.deviceId === 'string' && !this.peers.has(item.deviceId)) {
          void this.createHostPeer(item.deviceId);
        }
      }
      return;
    }
    if (message.type === 'device.disconnected' && typeof message.deviceId === 'string') {
      const peer = this.peers.get(message.deviceId);
      if ((message.reason === 'signaling-disconnected' || message.reason === 'connection-closed'
        || message.reason === 'sync-unavailable' || message.reason === 'sync-rate-limit')
        && !this.relay && peer?.pc && peer.channel?.readyState === 'open') return;
      this.peerRecoveryAttempts.delete(message.deviceId);
      this.closePeer(message.deviceId, 'device-disconnected');
    }
    this.onMessage(message as SyncMessage);
  }

  private createPeer(deviceId: string, pc: RTCPeerConnection | null): PeerState {
    const peer: PeerState = {
      deviceId,
      pc,
      channel: null,
      remoteDescriptionReady: false,
      pendingRemoteCandidates: [],
      pendingLocalCandidates: [],
      canSendLocalCandidates: false,
      localGatheringNotified: false,
      localCandidateCount: 0,
      remoteCandidateCount: 0,
      rejectedCandidateCount: 0,
      inlineRemoteCandidateCount: 0,
      localCandidateKinds: new Map(),
      remoteCandidateKinds: new Map(),
      assetSendQueue: Promise.resolve(),
      assetDeliveries: new Map(),
      sentAssetIds: new Set(),
      acknowledgements: new Map(),
      incomingTransfers: new Map(),
    };
    this.peers.set(deviceId, peer);
    if (!pc) return peer;
    peer.openTimer = window.setTimeout(() => {
      this.recoverPeer(peer, 'channel-open-timeout', LAN_CONNECTION_FAILED);
    }, 20000);
    pc.addEventListener('icecandidate', (event) => {
      if (!event.candidate || this.peers.get(deviceId) !== peer) return;
      const raw = event.candidate;
      const candidate: RTCIceCandidateInit = {
        candidate: raw.candidate,
        sdpMid: raw.sdpMid ?? null,
        sdpMLineIndex: raw.sdpMLineIndex ?? null,
        usernameFragment: raw.usernameFragment ?? null,
      };
      if (!isLanCandidate(candidate)) return;
      peer.localCandidateCount += 1;
      countCandidateKind(peer.localCandidateKinds, candidate.candidate ?? '');
      if (!peer.canSendLocalCandidates) peer.pendingLocalCandidates.push(candidate);
      else this.sendSignal(deviceId, { type: 'candidate', candidate });
    });
    pc.addEventListener('iceconnectionstatechange', () => {
      if (this.peers.get(deviceId) !== peer) return;
      this.reportDiagnostic?.(`LAN › 経路確認 ${pc.iceConnectionState}`);
    });
    pc.addEventListener('icegatheringstatechange', () => {
      if (this.peers.get(deviceId) !== peer || pc.iceGatheringState !== 'complete') return;
      if (this.role === 'host') this.sendHostGatheringComplete(peer);
      else this.reportDiagnostic?.(`LAN › 子機の候補収集完了（候補通知 ${peer.localCandidateCount}件）`);
    });
    pc.addEventListener('connectionstatechange', () => {
      if (this.peers.get(deviceId) !== peer || this.isStopped) return;
      if (pc.connectionState === 'connected') {
        if (peer.disconnectTimer !== undefined) window.clearTimeout(peer.disconnectTimer);
        peer.disconnectTimer = undefined;
        if (peer.stableTimer !== undefined) window.clearTimeout(peer.stableTimer);
        peer.stableTimer = window.setTimeout(() => {
          peer.stableTimer = undefined;
          this.peerRecoveryAttempts.delete(deviceId);
        }, 30_000);
      } else if (pc.connectionState === 'disconnected' && peer.openTimer === undefined) {
        if (this.role === 'speaker') this.onStatus('reconnecting', '親機に再接続しています');
        if (peer.disconnectTimer === undefined) {
          peer.disconnectTimer = window.setTimeout(() => {
            peer.disconnectTimer = undefined;
            if (pc.connectionState === 'disconnected') {
              this.recoverPeer(peer, 'peer-disconnected', 'LAN内の端末との接続が回復しません。再接続しています');
            }
          }, 5000);
        }
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.recoverPeer(peer, 'peer-failed', 'LAN内の端末との接続が切れました。再接続しています');
      }
    });
    pc.addEventListener('datachannel', (event) => this.attachDataChannel(peer, event.channel));
    return peer;
  }

  private async createHostPeer(deviceId: string): Promise<void> {
    if (this.peers.size >= MAX_PEERS) {
      this.onMessage(normalizeMessage({
        version: SPEAKER_SYNC_PROTOCOL_VERSION,
        type: 'error',
        message: '同時に接続できる子機は10台までです',
      }, deviceId));
      return;
    }
    if (this.relay) {
      this.openRelayPeer(deviceId);
      return;
    }
    let pc: RTCPeerConnection;
    try {
      pc = new RTCPeerConnection({ iceServers: [] });
    } catch {
      this.onStatus('error', WEBRTC_UNAVAILABLE);
      return;
    }
    const peer = this.createPeer(deviceId, pc);
    try {
      const channel = pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
      this.attachDataChannel(peer, channel);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (this.peers.get(deviceId) !== peer) return;
      // Use the SDP from before gathering. Some browsers register their mDNS
      // names only after applying the answer, so candidates are sent then.
      const sdp = offer.sdp?.replace(/^a=(?:candidate:[^\r\n]*|end-of-candidates)\r?\n/gm, '');
      this.sendSignal(deviceId, { type: 'offer', description: { type: 'offer', sdp } });
      this.reportDiagnostic?.('子機 › 接続提案を送信');
      this.scheduleLanStats(peer);
    } catch (error) {
      this.recoverPeer(peer, 'offer-failed', error instanceof Error ? error.message : 'WebRTC接続を開始できませんでした');
    }
  }

  private openRelayPeer(deviceId: string): void {
    const socket = this.signalSocket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    if (this.role === 'host') {
      socket.send(JSON.stringify({ version: SPEAKER_SYNC_PROTOCOL_VERSION, type: 'relay.open', payload: { targetDeviceId: deviceId } }));
    }
    const peer = this.createPeer(deviceId, null);
    const channel = new RelayChannel(socket, deviceId);
    this.attachDataChannel(peer, channel);
    channel.open();
  }

  private async handlePeerSignal(deviceId: string, signal: Record<string, unknown>): Promise<void> {
    if (signal.type !== 'offer' && signal.type !== 'answer' && signal.type !== 'candidate') return;
    let peer = this.peers.get(deviceId);
    if (!peer && this.role === 'speaker' && signal.type === 'offer' && !this.relay) {
      try {
        peer = this.createPeer('host', new RTCPeerConnection({ iceServers: [] }));
      } catch {
        this.reportDiagnostic?.('LAN › このブラウザーでWebRTCを開始できませんでした');
        this.close();
        this.onStatus('error', WEBRTC_UNAVAILABLE);
        return;
      }
    }
    if (!peer?.pc) return;
    let operation = '相手の接続情報を適用';
    try {
      if (signal.type === 'candidate') {
        operation = '相手のLAN候補を追加';
        if (!isRecord(signal.candidate) || typeof signal.candidate.candidate !== 'string' || signal.candidate.candidate.length > 4096) return;
        const candidate = signal.candidate as unknown as RTCIceCandidateInit;
        const gatheringComplete = this.role === 'speaker' && candidate.candidate === '';
        if (!gatheringComplete && !isLanCandidate(candidate)) return;
        if (!gatheringComplete) {
          peer.remoteCandidateCount += 1;
          countCandidateKind(peer.remoteCandidateKinds, candidate.candidate ?? '');
        }
        if (!peer.remoteDescriptionReady) peer.pendingRemoteCandidates.push(candidate);
        else {
          await this.addRemoteCandidate(peer, candidate);
          if (gatheringComplete && this.peers.get(deviceId) === peer) {
            this.reportDiagnostic?.(`LAN › 親機の候補受信完了（追加通知 ${peer.remoteCandidateCount}件）`);
          }
        }
        return;
      }
      if (!isRecord(signal.description) || (signal.description.type !== 'offer' && signal.description.type !== 'answer')
        || typeof signal.description.sdp !== 'string' || signal.description.sdp.length > 16 * 1024) return;
      const description = filterLanCandidates({
        type: signal.description.type,
        sdp: signal.description.sdp,
      });
      await peer.pc.setRemoteDescription(description);
      if (this.peers.get(deviceId) !== peer) return;
      const inlineCandidates = descriptionCandidates(description.sdp);
      peer.inlineRemoteCandidateCount = inlineCandidates.size;
      for (const candidate of inlineCandidates) countCandidateKind(peer.remoteCandidateKinds, candidate);
      if (signal.type === 'offer') {
        this.reportDiagnostic?.(peer.inlineRemoteCandidateCount
          ? `LAN › 親機の提案にLAN候補 ${peer.inlineRemoteCandidateCount}件`
          : 'LAN › 親機からの候補通知を待機');
      }
      peer.remoteDescriptionReady = true;
      if (signal.type === 'answer' && this.role === 'host') {
        this.reportDiagnostic?.(`子機 › 接続応答を適用（LAN候補 ${peer.inlineRemoteCandidateCount}件）`);
        this.releaseLocalCandidates(peer);
        this.sendHostGatheringComplete(peer);
      }
      if (signal.type === 'offer' && this.role === 'speaker') {
        operation = '親機への接続応答を作成';
        const answer = await peer.pc.createAnswer();
        await this.sendLocalAnswer(peer, answer);
        if (this.peers.get(deviceId) !== peer) return;
        this.reportDiagnostic?.('親機 › 接続応答を送信');
        this.scheduleLanStats(peer);
      }
      operation = '受信済みのLAN候補を追加';
      await this.flushRemoteCandidates(peer);
    } catch (error) {
      if (this.peers.get(deviceId) === peer) this.reportDiagnostic?.(`LAN › ${operation}できませんでした`);
      this.recoverPeer(peer, 'signaling-failed', error instanceof Error ? error.message : 'WebRTCシグナリングに失敗しました');
    }
  }

  private attachDataChannel(peer: PeerState, channel: SyncChannel): void {
    if (channel.label !== DATA_CHANNEL_LABEL) {
      channel.close();
      return;
    }
    peer.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = BUFFERED_LOW_BYTES;
    channel.addEventListener('open', () => {
      if (this.peers.get(peer.deviceId) !== peer) return;
      window.clearTimeout(peer.openTimer);
      peer.openTimer = undefined;
      window.clearTimeout(peer.diagnosticTimer);
      void this.reportLanStats(peer);
      if (peer.stableTimer !== undefined) window.clearTimeout(peer.stableTimer);
      peer.stableTimer = window.setTimeout(() => {
        peer.stableTimer = undefined;
        this.peerRecoveryAttempts.delete(peer.deviceId);
      }, 30_000);
      if (this.role === 'speaker') {
        this.reportDiagnostic?.('データ通信 › チャネル確立。時計同期を開始');
        this.clockFilter.reset();
        this.latestEstimate = this.clockFilter.get();
        this.onClock(this.latestEstimate);
        this.onStatus('clock-syncing');
        this.fastSamplesRemaining = 20;
        this.lastClockResponseAt = performance.now();
        // WebKit can dispatch DataChannel open just before the first native send is ready.
        this.startClockSync(50);
        this.waitForInitialClock(peer);
      } else {
        this.onMessage(normalizeMessage({ version: SPEAKER_SYNC_PROTOCOL_VERSION, type: 'device.connected', connectedAt: Date.now() }, peer.deviceId));
        this.sendHostSnapshot(peer);
        this.sendFutureChimes(peer);
        const now = performance.now();
        const assets = [...this.cachedAssets.values()].sort((left, right) => {
          const leftDeadline = this.assetDeadline(left.assetId, now);
          const rightDeadline = this.assetDeadline(right.assetId, now);
          return leftDeadline === rightDeadline ? 0 : leftDeadline - rightDeadline;
        });
        for (const asset of assets) this.queueAssetForSpeaker(peer, asset);
      }
    });
    channel.addEventListener('message', (rawEvent) => {
      const event = rawEvent as MessageEvent<unknown>;
      if (this.peers.get(peer.deviceId) !== peer) return;
      if (event.data instanceof ArrayBuffer) {
        void this.handleAssetChunk(peer, event.data);
        return;
      }
      if (typeof event.data !== 'string' || event.data.length > MAX_JSON_BYTES) return;
      let message: unknown;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!isRecord(message) || message.version !== SPEAKER_SYNC_PROTOCOL_VERSION || typeof message.type !== 'string') return;
      if (message.type.startsWith('asset.')) {
        void this.handleAssetMessage(peer, message);
        return;
      }
      if (message.type === 'clock.request' && this.role === 'host') {
        this.answerClockRequest(peer, message);
        return;
      }
      if (message.type === 'clock.response' && this.role === 'speaker') {
        this.handleClockResponse(peer, message);
        return;
      }
      const normalized = normalizeMessage(message, this.role === 'host' ? peer.deviceId : undefined);
      if (this.role === 'speaker') this.receiveHostMessage(normalized);
      else this.onMessage(normalized);
    });
    channel.addEventListener('close', () => {
      if (this.peers.get(peer.deviceId) !== peer) return;
      if (!this.isStopped) {
        this.recoverPeer(peer, 'data-channel-closed', '端末との接続が切れました。再接続しています');
      }
    });
    channel.addEventListener('error', (event) => {
      const rtcError = (event as RTCErrorEvent).error;
      const detail = rtcError?.message ? `: ${rtcError.message}` : '';
      this.recoverPeer(peer, 'data-channel-error', `P2Pデータ通信でエラーが発生しました${detail}。再接続しています`);
    });
  }

  private recoverPeer(peer: PeerState, reason: string, detail: string): void {
    if (this.peers.get(peer.deviceId) !== peer || this.isStopped) return;
    const { deviceId } = peer;
    if (this.role === 'host') {
      this.reportDiagnostic?.(`LAN › 子機との試行を終了（${reason}、${this.describeLanCandidates(peer)}）`);
      this.onMessage(normalizeMessage({ version: SPEAKER_SYNC_PROTOCOL_VERSION, type: 'device.disconnected' }, deviceId));
    } else {
      if (reason === 'playback-link-timeout') {
        this.reportDiagnostic?.('時計同期 › 親機の応答が途切れたため子機の再生を停止');
      } else if (reason === 'clock-refresh-timeout') {
        this.reportDiagnostic?.(`時計同期 › 応答を${RELAY_CLOCK_PROBE_LIMIT}回確認できず再接続`);
      } else if (reason === 'clock-sync-timeout') {
        this.reportDiagnostic?.(`時計同期 › タイムアウト（有効サンプル ${this.latestEstimate.sampleCount}/8）`);
      } else {
        const routes = peer.pc ? `（${this.describeLanCandidates(peer)}）` : '';
        this.reportDiagnostic?.(`データ通信 › ${reason}${routes}`);
      }
      this.signalRetryDetail = detail;
      this.onStatus('reconnecting', detail);
    }
    this.closePeer(deviceId, reason);
    if (this.role === 'host') {
      const attempt = this.peerRecoveryAttempts.get(deviceId) ?? 0;
      this.peerRecoveryAttempts.set(deviceId, attempt + 1);
      const baseDelay = Math.min(10_000, 500 * 2 ** Math.min(attempt, 5));
      const timer = window.setTimeout(() => {
        this.peerRecoveryTimers.delete(deviceId);
        if (!this.isStopped && this.signalSocket?.readyState === WebSocket.OPEN && !this.peers.has(deviceId)) {
          void this.createHostPeer(deviceId);
        }
      }, Math.round(baseDelay * (0.8 + Math.random() * 0.4)));
      this.peerRecoveryTimers.set(deviceId, timer);
    } else {
      if (this.signalSocket && this.signalSocket.readyState < WebSocket.CLOSING) this.signalSocket.close(4000, reason);
      else this.connect();
    }
  }

  private sendHostSnapshot(peer: PeerState): void {
    this.sendToPeer(peer, 'session.snapshot', {
    });
  }

  private queueAssetForSpeaker(peer: PeerState, asset: PeerEncryptedAsset): void {
    if (peer.sentAssetIds.has(asset.assetId) || peer.assetDeliveries.has(asset.assetId)) return;
    void this.enqueueAsset(peer, asset)
      .then(() => this.sendFutureChimes(peer))
      .catch((error: unknown) => {
        if (this.peers.get(peer.deviceId) !== peer) return;
        this.reportDiagnostic?.('音源 › 子機への音源転送に失敗');
        this.onMessage(normalizeMessage({
          version: SPEAKER_SYNC_PROTOCOL_VERSION,
          type: 'device.error',
          message: error instanceof Error ? error.message : '子機に音源を転送できませんでした',
          assetId: asset.assetId,
        }, peer.deviceId));
      });
  }

  private assetDeadline(assetId: string, now: number): number {
    let deadline = Infinity;
    for (const event of this.futureChimes.values()) {
      if (event.assetId === assetId && typeof event.startAtServerMs === 'number' && event.startAtServerMs >= now) {
        deadline = Math.min(deadline, event.startAtServerMs);
      }
    }
    return deadline;
  }

  private sendFutureChimes(peer: PeerState): void {
    const now = performance.now();
    for (const [scheduleId, event] of this.futureChimes) {
      if (typeof event.startAtServerMs !== 'number' || event.startAtServerMs <= now + SYNC_CHIME_MIN_LEAD_MS) {
        this.futureChimes.delete(scheduleId);
        continue;
      }
      this.sendToPeer(peer, 'chime.schedule', { event });
    }
  }

  private answerClockRequest(peer: PeerState, message: Record<string, unknown>): void {
    const payload = isRecord(message.payload) ? message.payload : {};
    if (typeof payload.requestId !== 'string' || payload.requestId.length > 128 || typeof payload.t1 !== 'number' || !Number.isFinite(payload.t1)) return;
    const t2 = performance.now();
    const t3 = performance.now();
    this.sendWire(peer.channel, 'clock.response', {
      requestId: payload.requestId,
      // Repair missed pauses or volume changes while the child believes it is playing.
      t1: payload.t1,
      t2,
      t3,
      serverInstanceId: this.clockInstanceId,
      serverMonotonicOriginMs: 0,
      serverWallClockOriginMs: performance.timeOrigin,
    });
  }

  private receiveHostMessage(message: SyncMessage): void {
    this.trackRemotePlayback(message);
    this.onMessage(message);
  }

  private trackRemotePlayback(message: SyncMessage): void {
    if (message.type === 'chime.schedule' && isChimeEvent(message.event)) {
      if (!this.remoteChimes.has(message.event.eventId)) this.remoteChimes.set(message.event.eventId, message.event);
      if (this.remoteChimes.size > 128) {
        const oldest = this.remoteChimes.keys().next().value;
        if (oldest !== undefined) this.remoteChimes.delete(oldest);
      }
    } else if (message.type === 'chime.cancel') {
      for (const [id, event] of this.remoteChimes) {
        if (event.scheduleId !== message.scheduleId || event.revision >= Number(message.revision)) continue;
        if (scheduledOccurrenceMs(event) !== undefined && event.playback?.hasStarted?.()) continue;
        this.remoteChimes.delete(id);
      }
    } else return;
    const now = performance.now();
    if (!this.remotePlaybackPending(now)) this.playbackWatchStartedAt = undefined;
    else if (this.playbackWatchStartedAt === undefined) {
      this.playbackWatchStartedAt = now;
      if (this.latestEstimate.ready) this.startClockSync();
    }
  }

  private remotePlaybackPending(now: number): boolean {
    if (this.latestEstimate.ready) {
      const hostNow = now + this.latestEstimate.offsetMs;
      for (const [id, event] of this.remoteChimes) {
        if (!event.playback && event.startAtServerMs + event.durationSec * 1000 + 500 <= hostNow) this.remoteChimes.delete(id);
      }
    }
    return this.remoteChimes.size > 0;
  }

  private playbackDeadline(): number {
    return Math.max(this.lastClockResponseAt, this.playbackWatchStartedAt ?? 0) + SYNC_OUTPUT_LEASE_MS;
  }

  private stopDisconnectedPlayback(peer: PeerState): void {
    this.recoverPeer(peer, 'playback-link-timeout', '親機との通信が途切れたため同期再生を停止しました。');
  }

  private startClockSync(initialDelayMs = 0): void {
    this.stopClockTimer();
    const clockPeer = this.peers.get('host');
    if (clockPeer?.channel?.readyState !== 'open') return;
    if (this.publicAssetsOnly) document.addEventListener('visibilitychange', this.refreshRelayClockOnForeground);
    const tick = () => {
      if (this.peers.get('host') !== clockPeer || clockPeer.channel?.readyState !== 'open') return;
      const now = performance.now();
      const playbackPending = this.remotePlaybackPending(now);
      if (!playbackPending) this.playbackWatchStartedAt = undefined;
      const playbackDeadline = this.playbackDeadline();
      if (playbackPending && this.latestEstimate.ready && now >= playbackDeadline) {
        const peer = this.peers.get('host');
        if (peer) this.stopDisconnectedPlayback(peer);
        return;
      }
      if (this.publicAssetsOnly && this.latestEstimate.ready && now - this.lastClockResponseAt >= RELAY_CLOCK_STALE_MS) {
        this.probeRelayClock(now, tick);
        return;
      }
      this.requestClockSample();
      const delay = this.fastSamplesRemaining > 0 ? (this.publicAssetsOnly ? 200 : 100)
        : playbackPending && now - this.lastClockResponseAt > PLAYBACK_CLOCK_INTERVAL_MS * 1.5 ? 500
        : playbackPending ? PLAYBACK_CLOCK_INTERVAL_MS : this.publicAssetsOnly ? RELAY_CLOCK_INTERVAL_MS : 2000;
      if (this.fastSamplesRemaining > 0) this.fastSamplesRemaining -= 1;
      this.clockTimer = window.setTimeout(tick, playbackPending && this.latestEstimate.ready ? Math.min(delay, playbackDeadline - now) : delay);
    };
    if (initialDelayMs) this.clockTimer = window.setTimeout(tick, initialDelayMs);
    else tick();
  }

  private readonly refreshRelayClockOnForeground = (): void => {
    const now = performance.now();
    const interval = this.remotePlaybackPending(now) ? PLAYBACK_CLOCK_INTERVAL_MS : RELAY_CLOCK_STALE_MS;
    if (document.hidden || !this.latestEstimate.ready || now - this.lastClockResponseAt < interval) return;
    if (this.relayClockProbeCount && now - this.lastRelayClockProbeAt < RELAY_CLOCK_PROBE_INTERVAL_MS) return;
    this.startClockSync();
  };

  private probeRelayClock(now: number, tick: () => void): void {
    if (document.hidden) {
      this.relayClockProbeCount = 0;
      this.clockTimer = window.setTimeout(tick, RELAY_CLOCK_INTERVAL_MS);
      return;
    }
    // After a suspended timer, give the existing socket a fresh chance to answer.
    if (now - this.lastRelayClockProbeAt > 2 * RELAY_CLOCK_PROBE_INTERVAL_MS) this.relayClockProbeCount = 0;
    if (this.relayClockProbeCount >= RELAY_CLOCK_PROBE_LIMIT) {
      const peer = this.peers.get('host');
      if (peer) this.recoverPeer(peer, 'clock-refresh-timeout', '親機の時計同期が応答しません。再接続しています。');
      return;
    }
    if (!this.relayClockProbeCount) {
      this.reportDiagnostic?.('時計同期 › 同じ接続で親機の応答を確認');
      this.clearClockRequests();
      this.clockFilter.reset();
    }
    this.relayClockProbeCount += 1;
    this.lastRelayClockProbeAt = now;
    this.requestClockSample();
    this.clockTimer = window.setTimeout(tick, RELAY_CLOCK_PROBE_INTERVAL_MS);
  }

  private requestClockSample(): void {
    const peer = this.peers.get('host');
    if (this.role !== 'speaker' || peer?.channel?.readyState !== 'open' || this.pendingClock.size >= 3) return;
    const requestId = randomId();
    const t1 = performance.now();
    const timeoutId = window.setTimeout(() => this.pendingClock.delete(requestId), 2500);
    this.pendingClock.set(requestId, { t1, timeoutId });
    if (!this.sendWire(peer.channel, 'clock.request', {
      requestId, t1,
    })) {
      window.clearTimeout(timeoutId);
      this.pendingClock.delete(requestId);
    }
  }

  private waitForInitialClock(peer: PeerState): void {
    peer.clockSyncTimer = window.setTimeout(() => {
      peer.clockSyncTimer = undefined;
      if (this.peers.get(peer.deviceId) !== peer || this.latestEstimate.ready) return;
      if (document.hidden) this.waitForInitialClock(peer);
      else this.recoverPeer(peer, 'clock-sync-timeout', INITIAL_CLOCK_SYNC_FAILED);
    }, INITIAL_CLOCK_SYNC_TIMEOUT_MS);
  }

  private handleClockResponse(peer: PeerState, message: Record<string, unknown>): void {
    const payload = isRecord(message.payload) ? message.payload : {};
    if (typeof payload.requestId !== 'string') return;
    const pending = this.pendingClock.get(payload.requestId);
    if (!pending) return;
    window.clearTimeout(pending.timeoutId);
    this.pendingClock.delete(payload.requestId);
    const refreshing = this.latestEstimate.ready && !this.clockFilter.get().ready;
    const receivedAt = performance.now();
    if (this.latestEstimate.ready && receivedAt >= this.playbackDeadline() && this.remotePlaybackPending(receivedAt)) {
      this.stopDisconnectedPlayback(peer);
      return;
    }
    const estimate = this.clockFilter.add(
      pending.t1,
      Number(payload.t2),
      Number(payload.t3),
      receivedAt,
      String(payload.serverInstanceId ?? ''),
      Number(payload.serverMonotonicOriginMs),
      Number(payload.serverWallClockOriginMs),
    );
    if (!estimate) return;
    // Reconcile before renewing the output lease or correcting drift.
    this.lastClockResponseAt = receivedAt;
    if (this.relayClockProbeCount) {
      this.relayClockProbeCount = 0;
      this.fastSamplesRemaining = 12;
      this.startClockSync();
    }
    // Keep the last usable clock while fresh samples accumulate on the same connection.
    if (refreshing && !estimate.ready) return;
    if (estimate.ready && (!this.latestEstimate.ready || refreshing)) {
      this.reportDiagnostic?.(`時計同期 › ${refreshing ? '再計測完了' : '完了'}（RTT ${estimate.rttMs.toFixed(1)} ms）`);
    }
    this.latestEstimate = estimate;
    this.onClock(estimate);
    if (estimate.ready && this.role === 'speaker') {
      if (this.signalSocket?.readyState === WebSocket.OPEN) this.reconnectAttempt = 0;
      window.clearTimeout(peer.clockSyncTimer);
      peer.clockSyncTimer = undefined;
      this.onStatus('connected');
    }
  }

  private stopClockTimer(): void {
    if (this.clockTimer !== undefined) window.clearTimeout(this.clockTimer);
    this.clockTimer = undefined;
    if (this.publicAssetsOnly) document.removeEventListener('visibilitychange', this.refreshRelayClockOnForeground);
  }

  private clearClockRequests(): void {
    for (const item of this.pendingClock.values()) window.clearTimeout(item.timeoutId);
    this.pendingClock.clear();
  }

  private clearPendingClock(): void {
    this.clearClockRequests();
    this.relayClockProbeCount = 0;
    this.remoteChimes.clear();
    this.playbackWatchStartedAt = undefined;
    if (this.role === 'speaker') {
      this.clockFilter.reset();
      this.latestEstimate = this.clockFilter.get();
      this.onClock(this.latestEstimate);
    }
  }

  private sendSignal(targetDeviceId: string, signal: PeerSignal): void {
    const socket = this.signalSocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      if (this.signalQueue.length < 64) this.signalQueue.push({ targetDeviceId, signal });
      return;
    }
    socket.send(JSON.stringify({
      version: SPEAKER_SYNC_PROTOCOL_VERSION,
      type: 'rtc.signal',
      payload: { targetDeviceId, signal },
    }));
  }

  private flushSignals(): void {
    const queued = this.signalQueue.splice(0);
    for (const item of queued) this.sendSignal(item.targetDeviceId, item.signal);
  }

  private async sendLocalAnswer(peer: PeerState, draft: RTCSessionDescriptionInit): Promise<void> {
    const pc = peer.pc;
    if (!pc) return;
    await pc.setLocalDescription(draft);
    // Including the speaker's candidates lets the host begin checking
    // as soon as it applies this answer.
    await waitForLanCandidates(pc);
    if (this.peers.get(peer.deviceId) !== peer) return;
    const localDescription = pc.localDescription?.toJSON();
    if (!localDescription) throw new Error('端末の接続情報を作成できませんでした');
    const description = filterLanCandidates(localDescription);
    this.sendSignal(peer.deviceId, { type: 'answer', description });
    this.releaseLocalCandidates(peer, descriptionCandidates(description.sdp));
  }

  private releaseLocalCandidates(peer: PeerState, inlineCandidates?: ReadonlySet<string>): void {
    peer.canSendLocalCandidates = true;
    for (const candidate of peer.pendingLocalCandidates.splice(0)) {
      if (candidate.candidate && !inlineCandidates?.has(candidate.candidate)) {
        this.sendSignal(peer.deviceId, { type: 'candidate', candidate });
      }
    }
  }

  private sendHostGatheringComplete(peer: PeerState): void {
    if (!peer.canSendLocalCandidates || peer.localGatheringNotified || peer.pc?.iceGatheringState !== 'complete') return;
    peer.localGatheringNotified = true;
    this.sendSignal(peer.deviceId, { type: 'candidate', candidate: { candidate: '' } });
  }

  private describeLanCandidates(peer: PeerState): string {
    const local = this.role === 'host' ? '親機' : '子機';
    const remote = this.role === 'host' ? '子機' : '親機';
    return `${local}の候補通知 ${peer.localCandidateCount}件、${remote}の${this.role === 'host' ? '応答' : '提案'} ${peer.inlineRemoteCandidateCount}件、追加通知 ${peer.remoteCandidateCount}件、登録失敗 ${peer.rejectedCandidateCount}件、経路確認 ${peer.pc?.iceConnectionState}`;
  }

  private scheduleLanStats(peer: PeerState): void {
    if (!this.reportDiagnostic) return;
    peer.diagnosticTimer = window.setTimeout(() => void this.reportLanStats(peer), LAN_STATS_DELAY_MS);
  }

  private async reportLanStats(peer: PeerState): Promise<void> {
    const pc = peer.pc;
    if (!pc || !this.reportDiagnostic || this.peers.get(peer.deviceId) !== peer) return;
    try {
      const stats = await pc.getStats();
      if (this.peers.get(peer.deviceId) !== peer) return;
      const rows = [...stats.values()];
      const pairs = rows.filter((row) => row.type === 'candidate-pair') as RTCIceCandidatePairStats[];
      const counter = (key: 'requestsSent' | 'requestsReceived' | 'responsesReceived') => {
        const values = pairs.flatMap((pair) => typeof pair[key] === 'number' ? [pair[key]] : []);
        return values.length ? String(values.reduce((sum, value) => sum + value, 0)) : '—';
      };
      const remote = rows.filter((row) => row.type === 'remote-candidate').length;
      this.reportDiagnostic(`LAN › 統計 ${pc.iceConnectionState}、相手候補 ${remote}件、候補ペア ${pairs.length}件、確認要求 送信 ${counter('requestsSent')}／受信 ${counter('requestsReceived')}、応答受信 ${counter('responsesReceived')}`);
      this.reportDiagnostic(`LAN › 候補の種類 自端末 ${describeCandidateKinds(peer.localCandidateKinds)}、相手 ${describeCandidateKinds(peer.remoteCandidateKinds)}`);
    } catch {
      if (this.peers.get(peer.deviceId) === peer) this.reportDiagnostic('LAN › ICE統計を取得できませんでした');
    }
  }

  private async flushRemoteCandidates(peer: PeerState): Promise<void> {
    for (const candidate of peer.pendingRemoteCandidates.splice(0)) await this.addRemoteCandidate(peer, candidate);
  }

  private async addRemoteCandidate(peer: PeerState, candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await peer.pc?.addIceCandidate(candidate);
    } catch (error) {
      peer.rejectedCandidateCount += 1;
      // A delayed candidate can belong to the previous negotiation. Other
      // candidates can still connect, subject to the existing open timeout.
      if (!(error instanceof DOMException && error.name === 'OperationError')) throw error;
    }
  }

  private broadcast(type: string, payload: Record<string, unknown>): void {
    for (const peer of this.peers.values()) this.sendToPeer(peer, type, payload);
  }

  private sendToPeer(peer: PeerState, type: string, payload: Record<string, unknown>): boolean {
    if (peer.channel?.readyState !== 'open') return false;
    if (this.sendWire(peer.channel, type, payload)) return true;
    this.recoverPeer(peer, 'sync-delivery-failed', '端末への送信に失敗しました。再接続しています');
    return false;
  }

  private hasOpenPeer(): boolean {
    return [...this.peers.values()].some((peer) => peer.channel?.readyState === 'open');
  }

  private sendWire(channel: SyncChannel | null, type: string, payload: Record<string, unknown>): boolean {
    if (!channel || channel.readyState !== 'open') return false;
    const message = JSON.stringify({ version: SPEAKER_SYNC_PROTOCOL_VERSION, type, payload });
    if (message.length > MAX_JSON_BYTES) return false;
    try { channel.send(message); return true; } catch { return false; }
  }

  private enqueueAsset(peer: PeerState, asset: PeerEncryptedAsset): Promise<void> {
    if (peer.sentAssetIds.has(asset.assetId)) return Promise.resolve();
    const existing = peer.assetDeliveries.get(asset.assetId);
    if (existing) return existing;
    const transfer = peer.assetSendQueue.then(async () => {
      if (peer.sentAssetIds.has(asset.assetId)) return;
      await this.waitForChannelOpen(peer);
      try {
        await this.transferAsset(peer, asset);
      } catch (error) {
        if (error instanceof AssetRejectedError || this.peers.get(peer.deviceId) !== peer || peer.channel?.readyState !== 'open') throw error;
        await this.transferAsset(peer, asset);
      }
      peer.sentAssetIds.add(asset.assetId);
    }).finally(() => {
      peer.assetDeliveries.delete(asset.assetId);
    });
    peer.assetDeliveries.set(asset.assetId, transfer);
    peer.assetSendQueue = transfer.catch(() => {});
    return transfer;
  }

  private async transferAsset(peer: PeerState, asset: PeerEncryptedAsset): Promise<void> {
    const channel = peer.channel;
    if (!channel || channel.readyState !== 'open') throw new Error('子機とのP2P接続が開いていません');
    const transferId = randomId();
    const chunkCount = Math.ceil(asset.size / ASSET_CHUNK_BYTES);
    const ack = new Promise<void>((resolve, reject) => {
      const timeoutId = window.setTimeout(() => {
        peer.acknowledgements.delete(transferId);
        reject(new Error('子機への音源転送がタイムアウトしました'));
      }, ASSET_TRANSFER_TIMEOUT_MS);
      peer.acknowledgements.set(transferId, { resolve, reject, timeoutId });
    });
    // A disconnect can reject the acknowledgement while a chunk is still
    // waiting for channel capacity. Observe it until the send loop returns it.
    void ack.catch(() => {});
    if (!this.sendWire(channel, 'asset.manifest', {
      transferId,
      descriptor: {
        assetId: asset.assetId,
        keyId: asset.keyId,
        iv: asset.iv,
        size: asset.size,
        ciphertextHash: asset.ciphertextHash,
      },
      chunkSize: ASSET_CHUNK_BYTES,
      chunkCount,
    })) {
      this.rejectAssetAck(peer, transferId, new Error('音源転送を開始できませんでした'));
      return ack;
    }
    try {
      const bytes = new Uint8Array(asset.ciphertext);
      for (let index = 0; index < chunkCount; index += 1) {
        await this.waitForBufferedAmount(channel);
        const start = index * ASSET_CHUNK_BYTES;
        const chunk = bytes.subarray(start, Math.min(asset.size, start + ASSET_CHUNK_BYTES));
        channel.send(encodeAssetChunk(transferId, asset.assetId, index, chunk));
      }
      await this.waitForBufferedAmount(channel);
      if (!this.sendWire(channel, 'asset.complete', { transferId, assetId: asset.assetId })) {
        this.rejectAssetAck(peer, transferId, new Error('音源転送を完了できませんでした'));
      }
    } catch (error) {
      this.rejectAssetAck(peer, transferId, error instanceof Error ? error : new Error('音源を転送できませんでした'));
    }
    try {
      await ack;
    } catch (error) {
      this.sendWire(channel, 'asset.abort', { transferId });
      throw error;
    }
  }

  private waitForBufferedAmount(channel: SyncChannel): Promise<void> {
    if (channel.readyState !== 'open') return Promise.reject(new Error('P2P接続が切断されました'));
    if (channel.bufferedAmount <= BUFFERED_HIGH_BYTES) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timeoutId = window.setTimeout(() => {
        channel.removeEventListener('bufferedamountlow', onLow);
        reject(new Error('音源転送が混雑しています'));
      }, 15_000);
      const onLow = () => {
        window.clearTimeout(timeoutId);
        channel.removeEventListener('bufferedamountlow', onLow);
        if (channel.readyState !== 'open') reject(new Error('P2P接続が切断されました'));
        else resolve();
      };
      channel.addEventListener('bufferedamountlow', onLow);
      if (channel.bufferedAmount <= BUFFERED_LOW_BYTES) onLow();
    });
  }

  private async handleAssetMessage(peer: PeerState, message: Record<string, unknown>): Promise<void> {
    const payload = isRecord(message.payload) ? message.payload : {};
    if (message.type === 'asset.ack' || message.type === 'asset.error') {
      if (typeof payload.transferId !== 'string') return;
      if (message.type === 'asset.ack') this.resolveAssetAck(peer, payload.transferId);
      else this.rejectAssetAck(peer, payload.transferId, new AssetRejectedError(typeof payload.error === 'string' ? payload.error : '子機で音源を確認できませんでした'));
      return;
    }
    if (message.type === 'asset.evicted' && this.role === 'host') {
      if (typeof payload.assetId === 'string') peer.sentAssetIds.delete(payload.assetId);
      return;
    }
    if (this.role !== 'speaker') return;
    if (message.type === 'asset.abort') {
      if (typeof payload.transferId === 'string') peer.incomingTransfers.delete(payload.transferId);
      return;
    }
    if (message.type === 'asset.manifest') {
      const descriptor = payload.descriptor;
      const transferId = payload.transferId;
      const chunkSize = payload.chunkSize;
      const chunkCount = payload.chunkCount;
      if (typeof transferId !== 'string' || transferId.length > 128 || !isRecord(descriptor)
        || !this.validDescriptor(descriptor) || typeof chunkSize !== 'number' || !Number.isInteger(chunkSize) || chunkSize !== ASSET_CHUNK_BYTES
        || typeof chunkCount !== 'number' || !Number.isInteger(chunkCount) || chunkCount !== Math.ceil(Number(descriptor.size) / ASSET_CHUNK_BYTES)
        || Number(descriptor.size) > MAX_ASSET_BYTES) {
        this.sendWire(peer.channel, 'asset.error', { transferId, error: '音源マニフェストが不正です' });
        return;
      }
      const activeBytes = [...peer.incomingTransfers.values()].reduce((total, item) => total + item.descriptor.size, 0);
      if (peer.incomingTransfers.has(transferId) || peer.incomingTransfers.size >= 4
        || activeBytes + Number(descriptor.size) > MAX_CACHED_ASSET_BYTES) {
        this.sendWire(peer.channel, 'asset.error', { transferId, error: '同時音源転送の上限を超えました' });
        return;
      }
      const assetDescriptor = descriptor as unknown as ReceivedPeerAsset['descriptor'];
      const existing = this.getAsset(assetDescriptor.assetId);
      if (existing?.descriptor.ciphertextHash === assetDescriptor.ciphertextHash) {
        this.sendWire(peer.channel, 'asset.ack', { transferId, assetId: assetDescriptor.assetId });
        return;
      }
      peer.incomingTransfers.set(transferId, {
        transferId,
        descriptor: assetDescriptor,
        chunkSize,
        chunkCount,
        nextChunk: 0,
        receivedBytes: 0,
        chunks: [],
      });
      return;
    }
    if (message.type === 'asset.complete') {
      const transferId = payload.transferId;
      if (typeof transferId !== 'string') return;
      const transfer = peer.incomingTransfers.get(transferId);
      if (!transfer || payload.assetId !== transfer.descriptor.assetId || transfer.nextChunk !== transfer.chunkCount
        || transfer.receivedBytes !== transfer.descriptor.size) {
        this.sendWire(peer.channel, 'asset.error', { transferId, error: '音源データが不足しています' });
        peer.incomingTransfers.delete(transferId);
        return;
      }
      const ciphertext = new Uint8Array(transfer.receivedBytes);
      let offset = 0;
      for (const chunk of transfer.chunks) { ciphertext.set(chunk, offset); offset += chunk.byteLength; }
      const value: ReceivedPeerAsset = { descriptor: transfer.descriptor, ciphertext: ciphertext.buffer };
      try {
        const digest = bytesToBase64Url(await crypto.subtle.digest('SHA-256', ciphertext));
        if (digest !== transfer.descriptor.ciphertextHash) throw new Error('音源データの検証に失敗しました');
        await this.validateReceivedAsset?.(value);
      } catch (error) {
        if (peer.incomingTransfers.get(transferId) === transfer) {
          peer.incomingTransfers.delete(transferId);
          this.sendWire(peer.channel, 'asset.error', { transferId, error: error instanceof Error ? error.message : '音源データの検証に失敗しました' });
        }
        return;
      }
      if (this.peers.get(peer.deviceId) !== peer || peer.incomingTransfers.get(transferId) !== transfer) return;
      const previous = this.receivedAssets.get(transfer.descriptor.assetId);
      const additionalBytes = ciphertext.byteLength - (previous?.ciphertext.byteLength ?? 0);
      this.remotePlaybackPending(performance.now());
      for (const [assetId, entry] of this.receivedAssets) {
        if (this.receivedAssetBytes + additionalBytes <= MAX_CACHED_ASSET_BYTES) break;
        if (assetId === transfer.descriptor.assetId || this.assetWaiters.has(assetId)
          || [...this.remoteChimes.values()].some((event) => event.assetId === assetId)) continue;
        this.receivedAssets.delete(assetId);
        this.receivedAssetBytes -= entry.ciphertext.byteLength;
        this.sendWire(peer.channel, 'asset.evicted', { assetId });
      }
      if (this.receivedAssetBytes + additionalBytes > MAX_CACHED_ASSET_BYTES) {
        peer.incomingTransfers.delete(transferId);
        this.sendWire(peer.channel, 'asset.error', { transferId, error: '子機の音源キャッシュ上限を超えました' });
        return;
      }
      this.receivedAssets.delete(transfer.descriptor.assetId);
      this.receivedAssets.set(transfer.descriptor.assetId, value);
      this.receivedAssetBytes += additionalBytes;
      peer.incomingTransfers.delete(transferId);
      this.resolveAssetWaiters(transfer.descriptor.assetId, value);
      this.sendWire(peer.channel, 'asset.ack', { transferId, assetId: transfer.descriptor.assetId });
    }
  }

  private async handleAssetChunk(peer: PeerState, frame: ArrayBuffer): Promise<void> {
    if (this.role !== 'speaker') return;
    const decoded = decodeAssetChunk(frame);
    if (!decoded) return;
    const { header, chunk } = decoded;
    if (header.v !== 1 || header.type !== 'asset.chunk' || typeof header.transferId !== 'string'
      || typeof header.assetId !== 'string' || typeof header.index !== 'number' || !Number.isInteger(header.index)) return;
    const transfer = peer.incomingTransfers.get(header.transferId);
    if (!transfer || header.assetId !== transfer.descriptor.assetId || header.index !== transfer.nextChunk) {
      peer.incomingTransfers.delete(header.transferId);
      this.sendWire(peer.channel, 'asset.error', { transferId: header.transferId, error: '音源チャンクの順序が不正です' });
      return;
    }
    const expectedSize = Math.min(transfer.chunkSize, transfer.descriptor.size - transfer.receivedBytes);
    if (chunk.byteLength !== expectedSize || transfer.receivedBytes + chunk.byteLength > transfer.descriptor.size) {
      peer.incomingTransfers.delete(header.transferId);
      this.sendWire(peer.channel, 'asset.error', { transferId: header.transferId, error: '音源チャンクのサイズが不正です' });
      return;
    }
    transfer.chunks.push(chunk.slice());
    transfer.receivedBytes += chunk.byteLength;
    transfer.nextChunk += 1;
  }

  private validDescriptor(value: Record<string, unknown>): boolean {
    return typeof value.assetId === 'string' && ASSET_ID_PATTERN.test(value.assetId)
      && typeof value.keyId === 'string' && value.keyId.length <= 128
      && typeof value.iv === 'string' && value.iv.length <= 64
      && typeof value.size === 'number' && Number.isInteger(value.size) && value.size > 0 && value.size <= MAX_ASSET_BYTES
      && typeof value.ciphertextHash === 'string' && HASH_PATTERN.test(value.ciphertextHash);
  }

  private waitForChannelOpen(peer: PeerState): Promise<void> {
    const channel = peer.channel;
    if (channel?.readyState === 'open') return Promise.resolve();
    if (!channel || channel.readyState === 'closed') return Promise.reject(new Error('子機とのP2P接続が開いていません'));
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        window.clearTimeout(timeoutId);
        channel.removeEventListener('open', onOpen);
        channel.removeEventListener('close', onClose);
      };
      const onOpen = () => { cleanup(); resolve(); };
      const onClose = () => { cleanup(); reject(new Error('子機とのP2P接続が切断されました')); };
      const timeoutId = window.setTimeout(() => {
        cleanup();
        reject(new Error('子機とのP2P接続がタイムアウトしました'));
      }, ASSET_TRANSFER_TIMEOUT_MS);
      channel.addEventListener('open', onOpen, { once: true });
      channel.addEventListener('close', onClose, { once: true });
      if (channel.readyState === 'open') onOpen();
    });
  }

  private validateAsset(asset: PeerEncryptedAsset): void {
    if (!isRecord(asset) || !ASSET_ID_PATTERN.test(asset.assetId) || typeof asset.keyId !== 'string' || asset.keyId.length > 128
      || typeof asset.iv !== 'string' || asset.iv.length > 64 || !HASH_PATTERN.test(asset.ciphertextHash)
      || !(asset.ciphertext instanceof ArrayBuffer) || !Number.isInteger(asset.size) || asset.size !== asset.ciphertext.byteLength
      || asset.size < 1 || asset.size > MAX_ASSET_BYTES) {
      throw new Error('暗号化音源の情報が不正です');
    }
  }

  private resolveAssetAck(peer: PeerState, transferId: string): void {
    const pending = peer.acknowledgements.get(transferId);
    if (!pending) return;
    window.clearTimeout(pending.timeoutId);
    peer.acknowledgements.delete(transferId);
    pending.resolve();
  }

  private rejectAssetAck(peer: PeerState, transferId: string, error: Error): void {
    const pending = peer.acknowledgements.get(transferId);
    if (!pending) return;
    window.clearTimeout(pending.timeoutId);
    peer.acknowledgements.delete(transferId);
    pending.reject(error);
  }

  private rejectAssetAcks(peer: PeerState, error: Error): void {
    for (const [transferId, pending] of peer.acknowledgements) {
      window.clearTimeout(pending.timeoutId);
      pending.reject(error);
      peer.acknowledgements.delete(transferId);
    }
  }

  private resolveAssetWaiters(assetId: string, asset: ReceivedPeerAsset): void {
    const waiters = this.assetWaiters.get(assetId);
    if (!waiters) return;
    this.assetWaiters.delete(assetId);
    for (const waiter of waiters) {
      window.clearTimeout(waiter.timeoutId);
      if (waiter.signal && waiter.abortHandler) waiter.signal.removeEventListener('abort', waiter.abortHandler);
      waiter.resolve(asset);
    }
  }

  private removeAssetWaiter(assetId: string, waiter: AssetWaiter): void {
    window.clearTimeout(waiter.timeoutId);
    if (waiter.signal && waiter.abortHandler) waiter.signal.removeEventListener('abort', waiter.abortHandler);
    const waiters = this.assetWaiters.get(assetId);
    waiters?.delete(waiter);
    if (waiters?.size === 0) this.assetWaiters.delete(assetId);
  }

  private rejectAllAssetWaiters(error: Error): void {
    for (const [assetId, waiters] of this.assetWaiters) {
      for (const waiter of waiters) {
        window.clearTimeout(waiter.timeoutId);
        if (waiter.signal && waiter.abortHandler) waiter.signal.removeEventListener('abort', waiter.abortHandler);
        waiter.reject(error);
      }
      this.assetWaiters.delete(assetId);
    }
  }

  private closePeer(deviceId: string, reason: string): void {
    const retryTimer = this.peerRecoveryTimers.get(deviceId);
    if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    this.peerRecoveryTimers.delete(deviceId);
    const peer = this.peers.get(deviceId);
    if (!peer) return;
    this.peers.delete(deviceId);
    if (this.role === 'speaker') {
      this.stopClockTimer();
      this.clearPendingClock();
    }
    window.clearTimeout(peer.openTimer);
    window.clearTimeout(peer.diagnosticTimer);
    window.clearTimeout(peer.clockSyncTimer);
    if (peer.disconnectTimer !== undefined) window.clearTimeout(peer.disconnectTimer);
    if (peer.stableTimer !== undefined) window.clearTimeout(peer.stableTimer);
    this.rejectAssetAcks(peer, new Error(reason));
    peer.incomingTransfers.clear();
    try { peer.channel?.close(); } catch { /* already closed */ }
    try { peer.pc?.close(); } catch { /* already closed */ }
  }

  private closePeers(): void {
    for (const deviceId of [...this.peers.keys()]) this.closePeer(deviceId, 'P2P connection closed');
  }
}
