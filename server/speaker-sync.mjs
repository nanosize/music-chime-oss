import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const PROTOCOL_VERSION = 1;
const MAX_JSON_BYTES = 8 * 1024;
const MAX_WS_BYTES = 16 * 1024;
const RELAY_BUFFER_LIMIT = 1024 * 1024;
const RELAY_MESSAGE_TYPES = {
  host: new Set(['session.snapshot', 'clock.response', 'chime.schedule', 'chime.cancel', 'calibration.probe', 'asset.manifest', 'asset.complete', 'asset.abort']),
  speaker: new Set(['clock.request', 'device.ready', 'device.error', 'device.metrics', 'device.calibration', 'asset.ack', 'asset.error', 'asset.evicted']),
};
const INVITE_TTL_MS = 10 * 60 * 1000;
const COOKIE_TTL_SECONDS = Number.parseInt(process.env.SPEAKER_SYNC_COOKIE_TTL_SECONDS ?? `${365 * 24 * 60 * 60}`, 10);
const MAX_ASSET_SIZE = Number.parseInt(process.env.SPEAKER_SYNC_MAX_ASSET_BYTES ?? `${32 * 1024 * 1024}`, 10);
const MAX_SESSION_ASSET_BYTES = Number.parseInt(process.env.SPEAKER_SYNC_MAX_SESSION_ASSET_BYTES ?? `${256 * 1024 * 1024}`, 10);
const MAX_TOTAL_ASSET_BYTES = Number.parseInt(process.env.SPEAKER_SYNC_MAX_TOTAL_ASSET_BYTES ?? `${1024 * 1024 * 1024}`, 10);
const ASSET_TTL_MS = Number.parseInt(process.env.SPEAKER_SYNC_ASSET_TTL_MS ?? `${24 * 60 * 60 * 1000}`, 10);
const ASSET_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../runtime/speaker-sync');
const HEARTBEAT_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 30_000;
const SESSION_TOKEN_HEADER = 'authorization';
const PROXY_SECRET_HEADER = 'x-music-chime-proxy-secret';
const FORWARDED_HOST_HEADER = 'x-music-chime-forwarded-host';
const FORWARDED_PROTO_HEADER = 'x-music-chime-forwarded-proto';
const FORWARDED_CLIENT_IP_HEADER = 'x-music-chime-forwarded-client-ip';

function token() {
  return randomBytes(32).toString('base64url');
}

function tokenMatches(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function workerProxyMetadata(request) {
  const expectedSecret = process.env.SPEAKER_SYNC_PROXY_SECRET;
  const suppliedSecret = request.headers[PROXY_SECRET_HEADER];
  if (!expectedSecret || typeof suppliedSecret !== 'string' || !tokenMatches(expectedSecret, suppliedSecret)) return null;

  const host = request.headers[FORWARDED_HOST_HEADER];
  const protocol = request.headers[FORWARDED_PROTO_HEADER];
  if (typeof host !== 'string' || host.length > 255 || /[\r\n\s]/.test(host)) return null;
  if (protocol !== 'http' && protocol !== 'https') return null;

  const clientIp = request.headers[FORWARDED_CLIENT_IP_HEADER];
  return {
    host,
    protocol,
    clientIp: typeof clientIp === 'string' && clientIp.length <= 64 ? clientIp : '',
  };
}

function send(ws, type, payload = {}) {
  if (ws?.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify({ version: PROTOCOL_VERSION, type, ...payload }));
    return true;
  } catch {
    return false;
  }
}

function finite(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function validRtcSignal(value, role) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!['offer', 'answer', 'candidate'].includes(value.type)) return false;
  if (role === 'host' && value.type === 'answer') return false;
  if (role === 'speaker' && value.type === 'offer') return false;

  if (value.type === 'offer' || value.type === 'answer') {
    const description = value.description;
    return description && typeof description === 'object' && !Array.isArray(description)
      && description.type === value.type
      && typeof description.sdp === 'string'
      && description.sdp.length > 0
      && description.sdp.length <= 12_000
      && Object.keys(description).every((key) => ['type', 'sdp'].includes(key));
  }

  const candidate = value.candidate;
  return candidate && typeof candidate === 'object' && !Array.isArray(candidate)
    && typeof candidate.candidate === 'string'
    && candidate.candidate.length <= 2_048
    && (candidate.sdpMid === undefined || candidate.sdpMid === null
      || typeof candidate.sdpMid === 'string' && candidate.sdpMid.length <= 256)
    && (candidate.sdpMLineIndex === undefined || candidate.sdpMLineIndex === null
      || Number.isInteger(candidate.sdpMLineIndex) && candidate.sdpMLineIndex >= 0 && candidate.sdpMLineIndex <= 255)
    && (candidate.usernameFragment === undefined || candidate.usernameFragment === null
      || typeof candidate.usernameFragment === 'string' && candidate.usernameFragment.length <= 256)
    && Object.keys(candidate).every((key) => ['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'].includes(key));
}

function validChimeEvent(value, session, now = performance.now()) {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.eventId !== 'string' || value.eventId.length < 1 || value.eventId.length > 160) return false;
  if (typeof value.scheduleId !== 'string' || value.scheduleId.length < 1 || value.scheduleId.length > 160) return false;
  if (!Number.isInteger(value.revision) || value.revision < 1) return false;
  if (typeof value.soundId !== 'string' || value.soundId.length < 1 || value.soundId.length > 160) return false;
  if (!['generated', 'built-in', 'encrypted'].includes(value.soundType)) return false;
  if (!finite(value.startAtServerMs, now + 100, now + 10 * 60_000)) return false;
  if (!finite(value.durationSec, 0.05, 120) || !finite(value.gain, 0, 4)) return false;
  if (value.soundType === 'encrypted') {
    const asset = session.assets.get(value.assetId);
    return typeof value.assetId === 'string' && /^[A-Za-z0-9_-]{40,64}$/.test(value.assetId)
      && value.keyId === session.keyId && asset?.keyId === session.keyId;
  }
  return value.assetId === undefined && value.keyId === undefined;
}

function reject(response, status, message) {
  const body = JSON.stringify({ error: message });
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

async function acquireAssetWriteLock(session) {
  const previous = session.assetWriteTail ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  session.assetWriteTail = tail;
  await previous;
  return () => {
    release();
    if (session.assetWriteTail === tail) session.assetWriteTail = Promise.resolve();
  };
}

function reply(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

async function readJson(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    const error = new Error('Content-Type must be application/json');
    error.status = 415;
    throw error;
  }
  const declaredLength = Number(request.headers['content-length'] ?? 0);
  if (declaredLength > MAX_JSON_BYTES) {
    const error = new Error('Request body is too large');
    error.status = 413;
    throw error;
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_JSON_BYTES) {
      const error = new Error('Request body is too large');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid JSON object');
    return value;
  } catch {
    const error = new Error('Invalid JSON body');
    error.status = 400;
    throw error;
  }
}

function sameOrigin(request) {
  const origin = request.headers.origin;
  const host = workerProxyMetadata(request)?.host ?? request.headers.host;
  if (typeof origin !== 'string' || typeof host !== 'string') return false;
  try {
    const parsed = new URL(origin);
    return ['http:', 'https:'].includes(parsed.protocol) && parsed.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function secureOriginOrLocal(request) {
  const origin = request.headers.origin;
  if (typeof origin !== 'string') return false;
  try {
    const parsed = new URL(origin);
    const workerProxy = workerProxyMetadata(request);
    if (workerProxy
      && parsed.protocol === 'https:'
      && workerProxy.protocol === 'https'
      && parsed.host.toLowerCase() === workerProxy.host.toLowerCase()) return true;
    const remote = request.socket.remoteAddress ?? '';
    const loopback = remote === '::1' || remote === '127.0.0.1' || remote === '::ffff:127.0.0.1';
    // Docker port publishing may replace the host's loopback address with a bridge IP.
    // Keep the same-origin check and only allow literal localhost origins in this mode.
    if (['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
      && (loopback || process.env.SPEAKER_SYNC_DOCKER_LOCALHOST === 'true')) return true;
    if (parsed.protocol !== 'https:') return false;
    if (request.socket.encrypted) return true;
    const trustedProxyAddresses = new Set(String(process.env.SPEAKER_SYNC_TRUSTED_PROXY_ADDRESSES ?? '127.0.0.1,::1,::ffff:127.0.0.1')
      .split(',').map((address) => address.trim()).filter(Boolean));
    const forwardedProtocol = String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
    return trustedProxyAddresses.has(remote) && forwardedProtocol === 'https';
  } catch { return false; }
}

function bearerToken(request) {
  const value = request.headers[SESSION_TOKEN_HEADER];
  return typeof value === 'string' && value.startsWith('Bearer ') ? value.slice(7) : '';
}

function parseCookies(request) {
  const output = new Map();
  const header = request.headers.cookie;
  if (typeof header !== 'string') return output;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (/^[A-Za-z0-9_-]{1,120}$/.test(name) && value.length <= 256) output.set(name, value);
  }
  return output;
}

function hostCookieName(sessionId) { return `mc_speaker_host_${sessionId}`; }
function deviceCookieName(deviceId) { return `mc_speaker_device_${deviceId}`; }

function cookieHeader(request, name, value, maxAgeSeconds = COOKIE_TTL_SECONDS) {
  const secure = String(request.headers.origin ?? '').startsWith('https://') ? '; Secure' : '';
  return `${name}=${value}; Max-Age=${maxAgeSeconds}; Path=/; HttpOnly; SameSite=Strict${secure}`;
}

function cookieToken(request, name) {
  return parseCookies(request).get(name) ?? '';
}

export function attachSpeakerSync(server) {
  const enabled = process.env.SPEAKER_SYNC_ENABLED !== 'false';
  const relay = process.env.SPEAKER_SYNC_RELAY === 'true';
  const requiredCreationKey = process.env.SPEAKER_SYNC_CREATION_KEY ?? '';
  const maxSessions = Number.parseInt(process.env.SPEAKER_SYNC_MAX_SESSIONS ?? '50', 10);
  const maxDevices = Number.parseInt(process.env.SPEAKER_SYNC_MAX_DEVICES ?? '10', 10);
  const sessions = new Map();
  let storedAssetBytes = 0;
  const assetStoreReady = rm(ASSET_ROOT, { recursive: true, force: true })
    .then(() => mkdir(ASSET_ROOT, { recursive: true }));
  const rateWindows = new Map();
  const serverInstanceId = randomUUID();
  const serverMonotonicOriginMs = performance.now();
  const serverWallClockOriginMs = Date.now();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_BYTES, perMessageDeflate: false,
    handleProtocols: () => 'music-chime.v1' });

  // Safari may send cookies to HTTPS but omit them on the WebSocket upgrade.
  // Bind each single-use ticket to the live host/session or paired device.
  const tickets = new WeakMap();
  function issueTicket(owner) {
    const now = Date.now();
    const pending = (tickets.get(owner) ?? []).filter(entry => entry.expires > now);
    const value = token();
    pending.push({ value, expires: now + 30_000 });
    tickets.set(owner, pending.slice(-8));
    return value;
  }

  function consumeTicket(sessionId, role, deviceId, protocol) {
    const session = sessions.get(sessionId);
    const device = role === 'speaker' ? session?.devices.get(deviceId) : undefined;
    const owner = device ?? (role === 'host' ? session : undefined);
    const pending = tickets.get(owner);
    if (!pending || !/^ticket\.[A-Za-z0-9_-]{43}$/.test(protocol)) return null;
    const index = pending.findIndex(entry => tokenMatches(entry.value, protocol.slice(7)));
    if (index < 0 || pending.splice(index, 1)[0].expires <= Date.now()) return null;
    return { session, role, device };
  }

  function rateLimited(request, limit = 600, scope = 'global') {
    const clientIp = workerProxyMetadata(request)?.clientIp;
    const ip = `${clientIp || request.socket.remoteAddress || 'unknown'}:${scope}`;
    const now = Date.now();
    const window = rateWindows.get(ip) ?? { startedAt: now, count: 0 };
    if (now - window.startedAt > 60_000) {
      window.startedAt = now;
      window.count = 0;
    }
    window.count += 1;
    rateWindows.set(ip, window);
    return window.count > limit;
  }

  function sessionForHost(request, sessionId = '') {
    if (sessionId) {
      return /^[0-9a-f-]{36}$/i.test(sessionId) ? getCookieSession(request, sessionId, 'host')?.session ?? null : null;
    }
    const auth = bearerToken(request);
    if (auth) {
      for (const session of sessions.values()) {
        if (tokenMatches(session.hostToken, auth)) return session;
      }
    }
    for (const session of sessions.values()) {
      if (tokenMatches(session.hostToken, cookieToken(request, hostCookieName(session.sessionId)))) return session;
    }
    return null;
  }

  function getCookieSession(request, sessionId, role, deviceId = '') {
    const session = sessions.get(sessionId);
    if (!session) return null;
    if (role === 'host') {
      return tokenMatches(session.hostToken, cookieToken(request, hostCookieName(sessionId))) ? { session, role: 'host' } : null;
    }
    const device = session.devices.get(deviceId);
    if (!device || !tokenMatches(device.token, cookieToken(request, deviceCookieName(deviceId)))) return null;
    return { session, role: 'speaker', device };
  }

  function getSessionForToken(auth) {
    if (!auth) return null;
    for (const session of sessions.values()) {
      if (session.hostToken === auth) return { session, role: 'host' };
      for (const device of session.devices.values()) {
        if (device.token === auth) return { session, role: 'speaker', device };
      }
    }
    return null;
  }

  function notifyHost(session, type, payload) {
    send(session.hostSocket, type, payload);
  }

  function removeDevice(session, deviceId, reason = 'disconnected') {
    const device = session.devices.get(deviceId);
    if (!device) return;
    session.devices.delete(deviceId);
    send(device.socket, 'session.ended', { reason });
    try { device.socket?.close(4001, reason); } catch { /* already closed */ }
    notifyHost(session, 'device.disconnected', { deviceId, reason });
    session.lastActivityAt = Date.now();
  }

  function dropSession(session, reason = 'session-ended') {
    sessions.delete(session.sessionId);
    send(session.hostSocket, 'session.ended', { reason });
    try { session.hostSocket?.close(4001, reason); } catch { /* already closed */ }
    for (const device of session.devices.values()) {
      send(device.socket, 'session.ended', { reason });
      try { device.socket?.close(4001, reason); } catch { /* already closed */ }
    }
    void assetStoreReady.then(() => rm(resolve(ASSET_ROOT, session.sessionId), { recursive: true, force: true })).catch(() => {});
    storedAssetBytes = Math.max(0, storedAssetBytes - session.assetBytes);
  }

  async function removeAsset(session, assetId) {
    const asset = session.assets.get(assetId);
    if (!asset) return;
    session.assets.delete(assetId);
    session.assetBytes = Math.max(0, session.assetBytes - asset.size);
    storedAssetBytes = Math.max(0, storedAssetBytes - asset.size);
    await rm(asset.path, { force: true }).catch(() => {});
  }

  async function sweepExpiredAssets(now = Date.now()) {
    if (!Number.isFinite(ASSET_TTL_MS) || ASSET_TTL_MS <= 0) return;
    for (const session of sessions.values()) {
      for (const [assetId, asset] of session.assets) {
        if (now - (asset.lastAccessedAt ?? asset.createdAt ?? now) > ASSET_TTL_MS) {
          await removeAsset(session, assetId);
        }
      }
    }
  }

  async function handle(request, response, pathname, searchParams = new URLSearchParams()) {
    if (!pathname.startsWith('/api/speaker-sync/')) return false;
    if (pathname === '/api/speaker-sync/capabilities') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' }).end();
        return true;
      }
      const value = { enabled, protocolVersion: PROTOCOL_VERSION, maxDevices, assetTtlMs: ASSET_TTL_MS, relay };
      if (request.method === 'HEAD') {
        response.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' }).end();
      } else reply(response, 200, value);
      return true;
    }
    if (!enabled) {
      reject(response, 503, 'Speaker sync is disabled on this server');
      return true;
    }
    const routeLimit = request.method === 'POST' && pathname === '/api/speaker-sync/sessions' ? 10
      : request.method === 'POST' && pathname === '/api/speaker-sync/join' ? 30
        : request.method === 'POST' && pathname === '/api/speaker-sync/invite' ? 30
          : request.method === 'POST' && pathname === '/api/speaker-sync/disconnect' ? 60
            : request.method === 'DELETE' && pathname === '/api/speaker-sync/session' ? 10
              : request.method === 'POST' && pathname === '/api/speaker-sync/leave' ? 60
                : null;
    if (rateLimited(request, 600) || (routeLimit !== null && rateLimited(request, routeLimit, pathname))) {
      reject(response, 429, 'Too many requests');
      return true;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD' && !sameOrigin(request)) {
      reject(response, 403, 'Origin is not allowed');
      return true;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD' && !secureOriginOrLocal(request)) {
      reject(response, 400, 'Speaker sync requires HTTPS (or localhost during development)');
      return true;
    }

    try {
      if (pathname === '/api/speaker-sync/sessions' && request.method === 'POST') {
        const body = await readJson(request);
        if (typeof body.keyId !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.keyId)) {
          reject(response, 400, 'Invalid key identifier');
          return true;
        }
        if (requiredCreationKey && body.creationKey !== requiredCreationKey) {
          reject(response, 403, 'Session creation is restricted');
          return true;
        }
        if (sessions.size >= maxSessions) {
          reject(response, 503, 'Session limit reached');
          return true;
        }
        const session = {
          sessionId: randomUUID(),
          hostToken: token(),
          inviteToken: token(),
          inviteExpiresAt: Date.now() + INVITE_TTL_MS,
          keyId: body.keyId,
          hostSocket: null,
          devices: new Map(),
          assets: new Map(),
          assetUploadLocks: new Set(),
          chimeEvents: new Map(),
          assetBytes: 0,
          createdAt: Date.now(),
          lastActivityAt: Date.now(),
          hostLastActivityAt: Date.now(),
          hostDisconnectedAt: 0,
        };
        sessions.set(session.sessionId, session);
        response.setHeader('Set-Cookie', cookieHeader(request, hostCookieName(session.sessionId), session.hostToken));
        reply(response, 201, { sessionId: session.sessionId, keyId: session.keyId });
        return true;
      }

      if (pathname === '/api/speaker-sync/join' && request.method === 'POST') {
        const body = await readJson(request);
        if (typeof body.sessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.sessionId)
          || typeof body.keyId !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.keyId)
          || typeof body.inviteToken !== 'string' || body.inviteToken.length < 32 || body.inviteToken.length > 256) {
          reject(response, 400, 'Invalid invite token');
          return true;
        }
        const session = sessions.get(body.sessionId);
        if (!session || session.keyId !== body.keyId || !tokenMatches(session.inviteToken, body.inviteToken) || session.inviteExpiresAt < Date.now()) {
          reject(response, 410, 'Invite has expired or was revoked');
          return true;
        }
        if (session.devices.size >= maxDevices) {
          reject(response, 409, 'This speaker session is full');
          return true;
        }
        const device = { deviceId: randomUUID(), token: token(), socket: null, connectedAt: Date.now(), metrics: null, calibrationMs: 0 };
        session.devices.set(device.deviceId, device);
        notifyHost(session, 'device.registered', { deviceId: device.deviceId, connectedAt: device.connectedAt });
        session.lastActivityAt = Date.now();
        response.setHeader('Set-Cookie', cookieHeader(request, deviceCookieName(device.deviceId), device.token));
        reply(response, 201, { sessionId: session.sessionId, deviceId: device.deviceId, keyId: session.keyId });
        return true;
      }

      if (pathname === '/api/speaker-sync/reconnect' && request.method === 'POST') {
        const body = await readJson(request);
        if (body.role === 'host' && typeof body.sessionId === 'string') {
          const authorized = getCookieSession(request, body.sessionId, 'host');
          if (!authorized) {
            if (/^[0-9a-f-]{36}$/i.test(body.sessionId)) response.setHeader('Set-Cookie', cookieHeader(request, hostCookieName(body.sessionId), '', 0));
            reject(response, 410, 'Host pairing has expired');
            return true;
          }
          authorized.session.lastActivityAt = Date.now();
          authorized.session.hostLastActivityAt = Date.now();
          response.setHeader('Set-Cookie', cookieHeader(request, hostCookieName(body.sessionId), authorized.session.hostToken));
          reply(response, 200, { sessionId: authorized.session.sessionId, role: 'host', keyId: authorized.session.keyId,
            webSocketTicket: body.webSocketTicket === true ? issueTicket(authorized.session) : undefined });
          return true;
        }
        if (body.role === 'speaker' && typeof body.sessionId === 'string' && typeof body.deviceId === 'string') {
          const authorized = getCookieSession(request, body.sessionId, 'speaker', body.deviceId);
          if (!authorized) {
            if (/^[0-9a-f-]{36}$/i.test(body.deviceId)) response.setHeader('Set-Cookie', cookieHeader(request, deviceCookieName(body.deviceId), '', 0));
            reject(response, 410, 'Speaker pairing has expired');
            return true;
          }
          authorized.session.lastActivityAt = Date.now();
          response.setHeader('Set-Cookie', cookieHeader(request, deviceCookieName(body.deviceId), authorized.device.token));
          reply(response, 200, { sessionId: authorized.session.sessionId, deviceId: authorized.device.deviceId, role: 'speaker', keyId: authorized.session.keyId,
            webSocketTicket: body.webSocketTicket === true ? issueTicket(authorized.device) : undefined });
          return true;
        }
        reject(response, 400, 'Invalid pairing request');
        return true;
      }

      if (pathname === '/api/speaker-sync/leave' && request.method === 'POST') {
        const body = await readJson(request);
        const authorized = typeof body.sessionId === 'string' && typeof body.deviceId === 'string'
          ? getCookieSession(request, body.sessionId, 'speaker', body.deviceId) : null;
        if (!authorized) { reject(response, 410, 'Speaker pairing has expired'); return true; }
        removeDevice(authorized.session, authorized.device.deviceId, 'speaker-left');
        response.setHeader('Set-Cookie', cookieHeader(request, deviceCookieName(authorized.device.deviceId), '', 0));
        reply(response, 200, { ok: true });
        return true;
      }

      if (pathname === '/api/speaker-sync/invite' && request.method === 'POST') {
        const session = sessionForHost(request, searchParams.get('sessionId') ?? '');
        if (!session) { reject(response, 401, 'Host session is invalid'); return true; }
        session.inviteToken = token();
        session.inviteExpiresAt = Date.now() + INVITE_TTL_MS;
        session.lastActivityAt = Date.now();
        reply(response, 200, { inviteToken: session.inviteToken, expiresAt: session.inviteExpiresAt });
        return true;
      }

      if (pathname === '/api/speaker-sync/disconnect' && request.method === 'POST') {
        const session = sessionForHost(request, searchParams.get('sessionId') ?? '');
        if (!session) { reject(response, 401, 'Host session is invalid'); return true; }
        const body = await readJson(request);
        if (typeof body.deviceId !== 'string' || !session.devices.has(body.deviceId)) {
          reject(response, 404, 'Speaker was not found');
          return true;
        }
        removeDevice(session, body.deviceId, 'disconnected-by-host');
        response.setHeader('Set-Cookie', cookieHeader(request, deviceCookieName(body.deviceId), '', 0));
        reply(response, 200, { ok: true });
        return true;
      }

      if (pathname === '/api/speaker-sync/session' && request.method === 'DELETE') {
        const requestedSessionId = searchParams.get('sessionId') ?? '';
        const authorized = /^[0-9a-f-]{36}$/i.test(requestedSessionId)
          ? getCookieSession(request, requestedSessionId, 'host') : null;
        const session = authorized?.session ?? null;
        if (!session) {
          if (/^[0-9a-f-]{36}$/i.test(requestedSessionId)) {
            response.setHeader('Set-Cookie', cookieHeader(request, hostCookieName(requestedSessionId), '', 0));
          }
          reject(response, 410, 'Host session has expired');
          return true;
        }
        dropSession(session);
        response.setHeader('Set-Cookie', [
          cookieHeader(request, hostCookieName(session.sessionId), '', 0),
          ...[...session.devices.keys()].map((deviceId) => cookieHeader(request, deviceCookieName(deviceId), '', 0)),
        ]);
        reply(response, 200, { ok: true });
        return true;
      }

      const assetCollectionMatch = /^\/api\/speaker-sync\/sessions\/([0-9a-f-]{36})\/assets$/i.exec(pathname);
      const assetMatch = /^\/api\/speaker-sync\/sessions\/([0-9a-f-]{36})\/assets\/([A-Za-z0-9_-]{40,64})$/i.exec(pathname);
      if (assetCollectionMatch && (request.method === 'GET' || request.method === 'HEAD')) {
        const sessionId = assetCollectionMatch[1];
        const role = searchParams.get('role');
        const deviceId = searchParams.get('deviceId') ?? '';
        if (role !== 'host' && role !== 'speaker') { reject(response, 400, 'Invalid asset access role'); return true; }
        const authorized = getCookieSession(request, sessionId, role === 'host' ? 'host' : 'speaker', deviceId);
        if (!authorized) { reject(response, 401, 'Speaker session is invalid'); return true; }
        const assets = [...authorized.session.assets.values()].map(({ assetId, keyId, iv, size, ciphertextHash }) => ({
          assetId, keyId, iv, size, ciphertextHash,
        }));
        if (request.method === 'HEAD') {
          response.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' }).end();
        } else reply(response, 200, { assets });
        return true;
      }

      if (assetMatch) {
        const sessionId = assetMatch[1];
        const assetId = assetMatch[2];
        const role = searchParams.get('role');
        const deviceId = searchParams.get('deviceId') ?? '';
        if (role !== 'host' && role !== 'speaker') { reject(response, 400, 'Invalid asset access role'); return true; }
        const authorized = getCookieSession(request, sessionId, role === 'host' ? 'host' : 'speaker', deviceId);
        if (!authorized) { reject(response, 401, 'Speaker session is invalid'); return true; }
        const { session } = authorized;
        if (request.method === 'PUT') {
          if (authorized.role !== 'host') { reject(response, 403, 'Only the host can upload assets'); return true; }
          const contentType = request.headers['content-type'] ?? '';
          const keyId = request.headers['x-speaker-key-id'];
          const iv = request.headers['x-speaker-iv'];
          const ciphertextHash = request.headers['x-speaker-ciphertext-sha256'];
          if (contentType !== 'application/octet-stream' || typeof keyId !== 'string' || !/^[0-9a-f-]{36}$/i.test(keyId)
            || typeof iv !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(iv)
            || typeof ciphertextHash !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ciphertextHash)) {
            reject(response, 400, 'Invalid encrypted asset metadata');
            return true;
          }
          if (keyId !== session.keyId) { request.resume(); reject(response, 409, 'Asset key identifier does not match the session'); return true; }
          const declaredLength = Number(request.headers['content-length'] ?? 0);
          if (declaredLength > MAX_ASSET_SIZE || declaredLength < 16) {
            request.resume();
            reject(response, 413, 'Encrypted asset size is outside the allowed range');
            return true;
          }
          await assetStoreReady;
          const sessionDirectory = resolve(ASSET_ROOT, session.sessionId);
          const finalPath = resolve(sessionDirectory, `${assetId}.enc`);
          const releaseUploadLock = await acquireAssetWriteLock(session);
          try {
            if (session.assetUploadLocks.has(assetId)) {
              request.resume();
              reject(response, 409, 'An upload for this asset is already in progress');
              return true;
            }
            session.assetUploadLocks.add(assetId);
            const existing = session.assets.get(assetId);
            if (existing && existing.keyId !== keyId) {
              request.resume();
              reject(response, 409, 'Asset identifier is already in use');
              return true;
            }
            await mkdir(sessionDirectory, { recursive: true });
            const temporaryPath = resolve(sessionDirectory, `.${assetId}.${randomUUID()}.tmp`);
            const hash = createHash('sha256');
            let bodySize = 0;
            const counter = new Transform({
              transform(chunk, _encoding, callback) {
                bodySize += chunk.length;
                if (bodySize > MAX_ASSET_SIZE) { callback(new Error('Asset exceeds the size limit')); return; }
                hash.update(chunk);
                callback(null, chunk);
              },
            });
            try {
            await pipeline(request, counter, createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 }));
            const actualHash = hash.digest('base64url');
            if (bodySize < 16 || actualHash !== ciphertextHash) throw new Error('Encrypted asset checksum is invalid');
            const sessionBytesAfterReplace = session.assetBytes - (existing?.size ?? 0) + bodySize;
            const totalBytesAfterReplace = storedAssetBytes - (existing?.size ?? 0) + bodySize;
            if (sessionBytesAfterReplace > MAX_SESSION_ASSET_BYTES || totalBytesAfterReplace > MAX_TOTAL_ASSET_BYTES) {
              throw new Error('Encrypted asset storage limit reached');
            }
            await rename(temporaryPath, finalPath);
            const now = Date.now();
            session.assets.set(assetId, {
              assetId, keyId, iv, size: bodySize, ciphertextHash, path: finalPath,
              createdAt: existing?.createdAt ?? now, lastAccessedAt: now,
            });
            session.assetBytes = sessionBytesAfterReplace;
            storedAssetBytes = totalBytesAfterReplace;
            session.lastActivityAt = Date.now();
            session.hostLastActivityAt = Date.now();
            reply(response, existing ? 200 : 201, { ok: true, duplicate: existing?.ciphertextHash === ciphertextHash, replaced: Boolean(existing) });
          } catch (error) {
            await rm(temporaryPath, { force: true }).catch(() => {});
            const message = error instanceof Error && error.message === 'Encrypted asset storage limit reached'
              ? error.message : 'Encrypted asset upload failed';
            reject(response, message === 'Encrypted asset storage limit reached' ? 413 : 400, message);
            }
          }
          finally {
            session.assetUploadLocks.delete(assetId);
            releaseUploadLock();
          }
          return true;
        }
        if (request.method === 'GET' || request.method === 'HEAD') {
          const asset = session.assets.get(assetId);
          if (!asset) { reject(response, 404, 'Encrypted asset was not found'); return true; }
          const accessedAsset = { ...asset, lastAccessedAt: Date.now() };
          session.assets.set(assetId, accessedAsset);
          await assetStoreReady;
          let info;
          try { info = await stat(accessedAsset.path); } catch { reject(response, 404, 'Encrypted asset was not found'); return true; }
          response.writeHead(200, {
            'Cache-Control': 'private, no-store',
            'Content-Length': info.size,
            'Content-Type': 'application/octet-stream',
            'X-Speaker-Key-Id': accessedAsset.keyId,
            'X-Speaker-IV': accessedAsset.iv,
            'X-Speaker-Ciphertext-SHA256': accessedAsset.ciphertextHash,
            'X-Content-Type-Options': 'nosniff',
          });
          if (request.method === 'HEAD') response.end();
          else {
            const stream = createReadStream(accessedAsset.path);
            response.once('close', () => stream.destroy());
            stream.once('error', () => response.destroy());
            stream.pipe(response);
          }
          return true;
        }
        if (request.method === 'DELETE') {
          if (authorized.role !== 'host') { reject(response, 403, 'Only the host can delete assets'); return true; }
          const asset = session.assets.get(assetId);
          if (!asset) { reject(response, 404, 'Encrypted asset was not found'); return true; }
          await removeAsset(session, assetId);
          reply(response, 200, { ok: true });
          return true;
        }
      }

      reject(response, 405, 'Method or endpoint not allowed');
    } catch (error) {
      reject(response, error.status ?? 400, error.message ?? 'Invalid request');
    }
    return true;
  }

  server.on('upgrade', (request, socket, head) => {
    let url;
    try { url = new URL(request.url ?? '/', 'http://localhost'); } catch { socket.destroy(); return; }
    if (url.pathname !== '/ws/speaker-sync' || !enabled || !sameOrigin(request) || !secureOriginOrLocal(request)) { socket.destroy(); return; }
    const protocols = String(request.headers['sec-websocket-protocol'] ?? '').split(',').map((value) => value.trim());
    const sessionId = url.searchParams.get('sessionId') ?? '';
    const role = url.searchParams.get('role') ?? '';
    const deviceId = url.searchParams.get('deviceId') ?? '';
    const ticket = protocols.find(value => value.startsWith('ticket.'));
    let authResult;
    if (protocols.includes('music-chime.v1') && /^[0-9a-f-]{36}$/i.test(sessionId) && (role === 'host' || role === 'speaker')) {
      authResult = ticket ? consumeTicket(sessionId, role, deviceId, ticket)
        : getCookieSession(request, sessionId, role, deviceId);
    }
    if (!authResult) { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    if (authResult.role === 'host' && url.searchParams.get('preserveHost') === '1'
      && authResult.session.hostSocket?.readyState === WebSocket.OPEN) {
      socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
      return;
    }
    const resumesDirectPeer = !relay && authResult.role === 'speaker' && url.searchParams.get('resumeDirect') === '1';
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request, authResult, resumesDirectPeer);
    });
  });

  wss.on('connection', (ws, _request, authResult, resumesDirectPeer) => {
    const { session, role, device } = authResult;
    session.lastActivityAt = Date.now();
    if (role === 'host') {
      if (session.hostSocket && session.hostSocket !== ws) {
        try { session.hostSocket.close(4002, 'host-replaced'); } catch { /* already closed */ }
      }
      session.hostSocket = ws;
      session.hostDisconnectedAt = 0;
      send(ws, 'session.hello', { role, sessionId: session.sessionId, serverInstanceId, relay });
      send(ws, 'session.snapshot', {
        sessionId: session.sessionId,
        serverInstanceId,
        devices: [...session.devices.values()].map(({ deviceId, connectedAt, metrics, calibrationMs, socket }) => ({
          deviceId, connected: socket?.readyState === WebSocket.OPEN, connectedAt, metrics, calibrationMs,
        })),
      });
    } else {
      if (device.socket && device.socket !== ws) device.socket.close(4002, 'speaker-replaced');
      device.socket = ws;
      send(ws, 'session.hello', { role, sessionId: session.sessionId, deviceId: device.deviceId, serverInstanceId, relay });
      send(ws, 'session.snapshot', { sessionId: session.sessionId, serverInstanceId });
      const now = performance.now();
      for (const event of session.chimeEvents.values()) {
        if (event.startAtServerMs - now > 500) send(ws, 'chime.schedule', { event });
      }
      notifyHost(session, 'device.connected', { deviceId: device.deviceId, connectedAt: device.connectedAt, freshConnection: !resumesDirectPeer });
      notifyHost(session, 'peer.ready', { deviceId: device.deviceId });
      if (session.hostSocket?.readyState !== WebSocket.OPEN) send(ws, relay ? 'relay.hostOffline' : 'peer.waiting');
    }

    let strikes = 0;
    let signalWindowStartedAt = Date.now();
    let signalCount = 0;
    ws.on('message', (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { strikes += 1; send(ws, 'error', { message: 'Invalid JSON' }); if (strikes >= 3) ws.close(1008, 'invalid-message'); return; }
      if (!message || message.version !== PROTOCOL_VERSION || typeof message.type !== 'string') {
        strikes += 1;
        send(ws, 'error', { message: 'Invalid protocol message' });
        if (strikes >= 3) ws.close(1008, 'invalid-message');
        return;
      }
      session.lastActivityAt = Date.now();
      if (role === 'host') session.hostLastActivityAt = Date.now();

      if (relay && ['relay.open', 'relay.frame'].includes(message.type)) {
        if ((role === 'host' ? session.hostSocket : device.socket) !== ws) return;
        const { targetDeviceId, data, binary } = message.payload ?? {};
        const recipient = role === 'host' ? session.devices.get(targetDeviceId)?.socket
          : targetDeviceId === 'host' ? session.hostSocket : null;
        if (recipient?.readyState !== WebSocket.OPEN) {
          send(ws, 'relay.sendFailed', { deviceId: targetDeviceId });
          return;
        }
        if (recipient.bufferedAmount > RELAY_BUFFER_LIMIT) {
          recipient.close(4000, 'relay-backpressure');
          send(ws, 'relay.sendFailed', { deviceId: targetDeviceId });
          return;
        }
        const sender = role === 'host' ? 'host' : device.deviceId;
        if (message.type === 'relay.open') {
          if (role === 'host') send(recipient, 'relay.open', { deviceId: sender });
          return;
        }
        if (typeof data !== 'string' || data.length > 14000 || typeof binary !== 'boolean') return;
        if (binary) {
          if (role !== 'host' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
        } else {
          let frame;
          try { frame = JSON.parse(data); } catch { return; }
          if (frame?.version !== PROTOCOL_VERSION || !RELAY_MESSAGE_TYPES[role].has(frame.type)) return;
        }
        if (!send(recipient, 'relay.frame', { deviceId: sender, data, binary })) {
          send(ws, 'relay.sendFailed', { deviceId: targetDeviceId });
        }
        return;
      }

      if (message.type === 'rtc.signal') {
        const payload = message.payload;
        const targetDeviceId = payload?.targetDeviceId;
        const signal = payload?.signal;
        const validTarget = role === 'host'
          ? typeof targetDeviceId === 'string' && /^[0-9a-f-]{36}$/i.test(targetDeviceId)
          : targetDeviceId === 'host';
        if (!validTarget || !validRtcSignal(signal, role)) {
          strikes += 1;
          send(ws, 'error', { message: 'Invalid peer signaling message' });
          if (strikes >= 3) ws.close(1008, 'invalid-signaling');
          return;
        }

        const now = Date.now();
        if (now - signalWindowStartedAt >= 60_000) {
          signalWindowStartedAt = now;
          signalCount = 0;
        }
        signalCount += 1;
        if (signalCount > 120) {
          strikes += 1;
          send(ws, 'error', { message: 'Too many peer signaling messages' });
          if (strikes >= 3) ws.close(1008, 'signaling-rate-limit');
          return;
        }

        const peerSocket = role === 'host'
          ? session.devices.get(targetDeviceId)?.socket
          : session.hostSocket;
        if (!peerSocket || peerSocket.readyState !== WebSocket.OPEN) {
          send(ws, 'error', { message: 'The peer is not connected to the signaling service' });
          return;
        }
        send(peerSocket, 'rtc.signal', {
          deviceId: role === 'host' ? 'host' : device.deviceId,
          signal,
        });
        return;
      }

      if (message.type === 'clock.request') {
        const t2 = performance.now();
        const payload = message.payload;
        if (!payload || typeof payload.requestId !== 'string' || !finite(payload.t1, 0, Number.MAX_SAFE_INTEGER)) {
          send(ws, 'error', { message: 'Invalid clock request' });
          return;
        }
        const t3 = performance.now();
        send(ws, 'clock.response', {
          payload: { requestId: payload.requestId, t1: payload.t1, t2, t3, serverInstanceId, serverMonotonicOriginMs, serverWallClockOriginMs },
        });
        return;
      }

      if (role === 'host' && message.type === 'chime.schedule') {
        const event = message.payload;
        if (!validChimeEvent(event, session)) {
          strikes += 1;
          send(ws, 'error', { message: 'Invalid or unavailable chime event' });
          if (strikes >= 3) ws.close(1008, 'invalid-message');
          return;
        }
        for (const [eventId, pending] of session.chimeEvents) {
          if (pending.scheduleId === event.scheduleId && pending.revision < event.revision) session.chimeEvents.delete(eventId);
        }
        session.chimeEvents.set(event.eventId, event);
        while (session.chimeEvents.size > 128) {
          const earliest = [...session.chimeEvents.values()].sort((left, right) => left.startAtServerMs - right.startAtServerMs)[0];
          if (!earliest) break;
          session.chimeEvents.delete(earliest.eventId);
        }
        for (const client of session.devices.values()) {
          if (client.socket?.readyState === WebSocket.OPEN) send(client.socket, 'chime.schedule', { event });
        }
        return;
      }

      if (role === 'host' && message.type === 'chime.cancel') {
        const value = message.payload;
        if (!value || typeof value.scheduleId !== 'string' || value.scheduleId.length < 1 || value.scheduleId.length > 160
          || !Number.isInteger(value.revision) || value.revision < 1) {
          send(ws, 'error', { message: 'Invalid chime cancellation' });
          return;
        }
        for (const [eventId, pending] of session.chimeEvents) {
          if (pending.scheduleId === value.scheduleId && pending.revision < value.revision) session.chimeEvents.delete(eventId);
        }
        for (const client of session.devices.values()) {
          if (client.socket?.readyState === WebSocket.OPEN) send(client.socket, 'chime.cancel', value);
        }
        return;
      }

      if (role === 'speaker' && message.type === 'device.metrics') {
        const value = message.payload;
        if (!value || !finite(value.rttMs, 0, 60_000) || !finite(value.clockOffsetMs, -86_400_000, 86_400_000)
          || !(value.syncErrorMs === null || finite(value.syncErrorMs, -60_000, 60_000))
          || typeof value.audioState !== 'string' || value.audioState.length > 32) {
          strikes += 1; send(ws, 'error', { message: 'Invalid device metrics' }); return;
        }
        device.metrics = { ...value, updatedAt: Date.now() };
        notifyHost(session, 'device.metrics', { deviceId: device.deviceId, metrics: device.metrics });
        return;
      }

      if (role === 'speaker' && message.type === 'device.calibration') {
        const value = message.payload?.manualDelayMs;
        if (!finite(value, -500, 500)) { strikes += 1; send(ws, 'error', { message: 'Invalid calibration value' }); return; }
        device.calibrationMs = Math.round(value);
        notifyHost(session, 'device.calibration', { deviceId: device.deviceId, manualDelayMs: device.calibrationMs });
        return;
      }

      if (role === 'speaker' && message.type === 'device.leave') {
        removeDevice(session, device.deviceId, 'speaker-left');
        return;
      }

      if (role === 'speaker' && ['device.ready', 'device.error'].includes(message.type)) {
        notifyHost(session, message.type, { deviceId: device.deviceId, payload: message.payload ?? {} });
        return;
      }

      strikes += 1;
      send(ws, 'error', { message: 'Message is not allowed for this role' });
      if (strikes >= 3) ws.close(1008, 'unauthorized-message');
    });

    ws.on('close', () => {
      if (role === 'host') {
        if (session.hostSocket === ws) {
          session.hostSocket = null;
          session.hostDisconnectedAt = Date.now();
          if (relay) {
            for (const child of session.devices.values()) send(child.socket, 'relay.hostOffline');
          }
        }
      } else if (device.socket === ws) {
        device.socket = null;
        notifyHost(session, 'device.disconnected', { deviceId: device.deviceId, reason: 'connection-closed' });
      }
    });
    ws.on('error', () => {});
  });

  const heartbeat = setInterval(() => {
    const now = Date.now();
    void sweepExpiredAssets(now);
    for (const session of sessions.values()) {
      for (const [eventId, event] of session.chimeEvents) {
        if (event.startAtServerMs + event.durationSec * 1000 + 5000 < performance.now()) session.chimeEvents.delete(eventId);
      }
      const clients = [session.hostSocket, ...[...session.devices.values()].map((item) => item.socket)].filter(Boolean);
      for (const ws of clients) {
        if (ws.isAlive === false) { try { ws.terminate(); } catch { /* already closed */ } continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch { ws.terminate(); }
      }
    }
    for (const [ip, window] of rateWindows) if (now - window.startedAt > 120_000) rateWindows.delete(ip);
  }, HEARTBEAT_MS);
  heartbeat.unref();
  wss.on('connection', (ws) => ws.on('pong', () => { ws.isAlive = true; }));

  server.on('close', () => {
    clearInterval(heartbeat);
    for (const session of sessions.values()) dropSession(session, 'server-shutdown');
    wss.close();
  });

  return { handle };
}
