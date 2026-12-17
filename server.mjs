import { createReadStream } from 'node:fs';
import { createServer as createSecureServer } from 'node:https';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachSpeakerSync } from './server/speaker-sync.mjs';

const projectDirectory = fileURLToPath(new URL('.', import.meta.url));
const buildDirectory = resolve(projectDirectory, process.env.BUILD_DIRECTORY ?? 'dist');
const host = process.env.HOST ?? '0.0.0.0';
const port = Number.parseInt(process.env.PORT ?? '3000', 10);

const contentTypes = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.mp3', 'audio/mpeg'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.webp', 'image/webp'],
]);

function parseByteRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return null;

  if (!match[1]) {
    const suffixLength = BigInt(match[2]);
    if (suffixLength <= 0n || size === 0) return 'unsatisfiable';
    return {
      start: suffixLength >= BigInt(size) ? 0 : size - Number(suffixLength),
      end: size - 1,
    };
  }

  const start = BigInt(match[1]);
  const requestedEnd = match[2] ? BigInt(match[2]) : BigInt(size - 1);
  if (start >= BigInt(size) || requestedEnd < start) return 'unsatisfiable';
  return {
    start: Number(start),
    end: Number(requestedEnd >= BigInt(size) ? BigInt(size - 1) : requestedEnd),
  };
}

function matchesIfRange(value, etag, lastModified) {
  if (!value) return true;
  if (value.startsWith('W/')) return false;
  if (value.startsWith('"')) return value === etag;
  const requestedDate = Date.parse(value);
  return Number.isFinite(requestedDate) && Date.parse(lastModified) <= requestedDate;
}

function isNotModified(request, etag, lastModified) {
  const ifNoneMatch = request.headers['if-none-match'];
  if (ifNoneMatch) {
    return ifNoneMatch.split(',').some((value) => value.trim() === '*' || value.trim().replace(/^W\//, '') === etag.replace(/^W\//, ''));
  }
  const ifModifiedSince = request.headers['if-modified-since'];
  return typeof ifModifiedSince === 'string'
    && Number.isFinite(Date.parse(ifModifiedSince))
    && Math.floor(Date.parse(lastModified) / 1000) <= Math.floor(Date.parse(ifModifiedSince) / 1000);
}

function sendJson(response, statusCode, value) {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

async function serveFile(request, response, pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    response.writeHead(400).end('Bad request');
    return;
  }

  const assetPath = decodedPath === '/speaker' || decodedPath === '/speaker/' ? '/speaker.html' : decodedPath;
  const requestedPath = resolve(buildDirectory, `.${assetPath}`);
  const relativePath = relative(buildDirectory, requestedPath);
  if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || relativePath.startsWith(sep)) {
    response.writeHead(403).end('Forbidden');
    return;
  }

  let filePath = requestedPath;
  let fileInfo;
  try {
    fileInfo = await stat(filePath);
    if (fileInfo.isDirectory()) {
      filePath = resolve(filePath, 'index.html');
      fileInfo = await stat(filePath);
    }
  } catch {
    if (pathname.startsWith('/api/')) {
      response.writeHead(404).end('Not found');
      return;
    }
    if (request.headers.accept?.includes('text/html')) {
      filePath = resolve(buildDirectory, 'index.html');
      try {
        fileInfo = await stat(filePath);
      } catch {
        response.writeHead(503).end('Application build is missing. Run npm run build first.');
        return;
      }
    } else {
      response.writeHead(404).end('Not found');
      return;
    }
  }

  if (!fileInfo.isFile()) {
    response.writeHead(404).end('Not found');
    return;
  }

  const extension = extname(filePath).toLowerCase();
  const isAudio = extension === '.mp3';
  const isHashedAsset = relativePath.startsWith(`assets${sep}`) && /-[\w-]{8,}\.(?:js|css)$/.test(filePath);
  const etag = `W/"${fileInfo.size.toString(16)}-${Math.trunc(fileInfo.mtimeMs).toString(16)}"`;
  const lastModified = fileInfo.mtime.toUTCString();
  const headers = {
    'Accept-Ranges': isAudio ? 'bytes' : 'none',
    'Cache-Control': filePath.endsWith('index.html')
      ? 'no-cache'
      : (isHashedAsset ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate'),
    'Content-Type': contentTypes.get(extension) ?? 'application/octet-stream',
    ETag: etag,
    'Last-Modified': lastModified,
    'X-Content-Type-Options': 'nosniff',
  };

  const rangeHeader = isAudio && typeof request.headers.range === 'string' ? request.headers.range : null;
  const range = rangeHeader ? parseByteRange(rangeHeader, fileInfo.size) : null;
  const ifRange = request.headers['if-range'];
  const useRange = rangeHeader !== null && range !== null && matchesIfRange(ifRange, etag, lastModified);

  if (!rangeHeader && isNotModified(request, etag, lastModified)) {
    response.writeHead(304, headers).end();
    return;
  }

  if (useRange && range === 'unsatisfiable') {
    response.writeHead(416, { ...headers, 'Content-Range': `bytes */${fileInfo.size}`, 'Content-Length': 0 }).end();
    return;
  }

  const start = useRange ? range.start : 0;
  const end = useRange ? range.end : fileInfo.size - 1;
  const statusCode = useRange ? 206 : 200;
  if (useRange) headers['Content-Range'] = `bytes ${start}-${end}/${fileInfo.size}`;
  headers['Content-Length'] = fileInfo.size === 0 ? 0 : end - start + 1;
  response.writeHead(statusCode, headers);
  if (request.method === 'HEAD' || fileInfo.size === 0) {
    response.end();
    return;
  }

  const stream = createReadStream(filePath, { start, end });
  response.once('close', () => stream.destroy());
  stream.once('error', (error) => {
    console.error(`Failed to read ${filePath}:`, error);
    if (!response.headersSent) response.writeHead(500);
    response.destroy();
  });
  stream.pipe(response);
}

const { TLS_CERT_FILE, TLS_KEY_FILE } = process.env;
if (Boolean(TLS_CERT_FILE) !== Boolean(TLS_KEY_FILE)) {
  throw new Error('Set both TLS_CERT_FILE and TLS_KEY_FILE to enable HTTPS');
}
const server = TLS_CERT_FILE ? createSecureServer({
  cert: await readFile(TLS_CERT_FILE),
  key: await readFile(TLS_KEY_FILE),
}) : createServer();

server.on('request', async (request, response) => {
  try {
    const requestUrl = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    if (requestUrl.pathname === '/api/health') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' }).end();
        return;
      }
      const body = {
        status: 'ok',
        runtime: 'nodejs',
        nodeVersion: process.version,
        generatedAt: new Date().toISOString(),
      };
      if (request.method === 'HEAD') {
        response.writeHead(200, {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        }).end();
      } else {
        sendJson(response, 200, body);
      }
      return;
    }

    if (await speakerSync.handle(request, response, requestUrl.pathname, requestUrl.searchParams)) return;

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    await serveFile(request, response, requestUrl.pathname);
  } catch (error) {
    console.error('Request failed:', error);
    if (!response.headersSent) response.writeHead(500);
    response.end('Internal server error');
  }
});

const speakerSync = attachSpeakerSync(server);

server.listen(port, host, () => {
  console.log(`音楽チャイム Node.js server listening at ${TLS_CERT_FILE ? 'https' : 'http'}://${host}:${server.address().port}`);
});
