import { createServer } from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { handleSync, RequestError } from './sync.js';

const MAX_BODY = 2 * 1024 * 1024;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const digest = (s) => createHash('sha256').update(s).digest();

/**
 * @param {{ store: ReturnType<import('./store.js').openStore>, token: string, webDir?: string|null,
 *   maxDriftMs?: number, pageSize?: number, now?: () => number, log?: (entry: object) => void }} opts
 */
export function createApp({ store, token, webDir = null, maxDriftMs = 10 * 60_000, pageSize = 1000, now = Date.now, log = () => {} }) {
  // Absolute, so the containment check below compares like with like.
  if (webDir) webDir = resolve(webDir);
  const expected = digest(`Bearer ${token}`);
  const authorized = (req) => timingSafeEqual(digest(req.headers.authorization ?? ''), expected);

  async function readJson(req) {
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) throw new RequestError('body too large', 413);
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw new RequestError('body too large', 413);
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new RequestError('body is not valid JSON');
    }
  }

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };

  async function serveStatic(req, res, path) {
    if (!webDir) return send(res, 404, { error: 'not found' });
    let decoded;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      throw new RequestError('malformed URL');
    }
    const rel = normalize(decoded).replace(/^(\.\.(\/|\\|$))+/, '');
    let file = join(webDir, rel);
    if (!file.startsWith(webDir + sep) && file !== webDir) return send(res, 404, { error: 'not found' });
    let info = await stat(file).catch(() => null);
    if (!info?.isFile()) {
      // App routes fall back to the shell; missing assets are real 404s.
      if (extname(rel)) return send(res, 404, { error: 'not found' });
      file = join(webDir, 'index.html');
      info = await stat(file).catch(() => null);
      if (!info) return send(res, 404, { error: 'not found' });
    }
    const hashed = file.includes(`${sep}assets${sep}`);
    res.writeHead(200, {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      // Hashed bundles never change; the shell and service worker must be revalidated.
      'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : await readFile(file));
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://local');
    if (url.pathname === '/healthz') return send(res, 200, { ok: true, ops: store.opCount() });

    if (url.pathname.startsWith('/v1/')) {
      if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
      if (url.pathname === '/v1/sync' && req.method === 'POST') {
        const body = await readJson(req);
        const out = handleSync(store, body, { now: now(), maxDriftMs, pageSize });
        log({ msg: 'sync', device: body.deviceId, pushed: out.accepted.length, rejected: out.rejected.length, pulled: out.ops.length });
        return send(res, 200, out);
      }
      if (url.pathname === '/v1/devices' && req.method === 'GET') {
        const head = store.maxSeq();
        return send(res, 200, {
          head,
          devices: store.devices().map((d) => ({
            id: d.id,
            firstSeen: d.first_seen,
            lastSeen: d.last_seen,
            pushed: d.pushed,
            behind: head - d.cursor,
          })),
        });
      }
      return send(res, 404, { error: 'not found' });
    }

    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url.pathname);
    return send(res, 405, { error: 'method not allowed' });
  }

  return createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (err) {
      if (err instanceof RequestError) {
        // Do not keep reading an oversized upload on this connection.
        return send(res, err.status, { error: err.message }, err.status === 413 ? { connection: 'close' } : {});
      }
      log({ level: 'error', msg: 'request failed', err: err.message });
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
    }
  });
}
