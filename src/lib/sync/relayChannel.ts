// A per-peer channel carried by the authenticated signaling WebSocket.
export class RelayChannel extends EventTarget {
  readonly label = 'music-chime.v1';
  readyState: RTCDataChannelState = 'connecting';
  binaryType: BinaryType = 'arraybuffer';
  bufferedAmountLowThreshold = 0;
  private lowTimer: number | undefined;

  constructor(private readonly socket: WebSocket, private readonly targetDeviceId: string) {
    super();
  }

  get bufferedAmount(): number { return this.socket.bufferedAmount; }

  open(): void {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== 'open' || this.socket.readyState !== WebSocket.OPEN) throw new Error('同期中継が切断されました');
    const binary = typeof data !== 'string';
    const encoded = typeof data === 'string' ? data : btoa(String.fromCharCode(...new Uint8Array(data)));
    this.socket.send(JSON.stringify({ version: 1, type: 'relay.frame', payload: { targetDeviceId: this.targetDeviceId, data: encoded, binary } }));
    if (this.bufferedAmount > this.bufferedAmountLowThreshold && this.lowTimer === undefined) {
      this.lowTimer = window.setInterval(() => {
        if (this.bufferedAmount > this.bufferedAmountLowThreshold) return;
        window.clearInterval(this.lowTimer);
        this.lowTimer = undefined;
        this.dispatchEvent(new Event('bufferedamountlow'));
      }, 25);
    }
  }

  receive(data: string, binary: boolean): void {
    if (this.readyState !== 'open') return;
    try {
      const decoded = binary ? Uint8Array.from(atob(data), character => character.charCodeAt(0)).buffer : data;
      this.dispatchEvent(new MessageEvent('message', { data: decoded }));
    } catch { /* malformed frame */ }
  }

  close(): void {
    window.clearInterval(this.lowTimer);
    this.lowTimer = undefined;
    this.readyState = 'closed';
    this.dispatchEvent(new Event('bufferedamountlow'));
    this.dispatchEvent(new Event('close'));
  }
}
