// Local HTTP + WebSocket API. The web page is only one client of this API;
// see docs/api.md for the contract other front ends (e.g. Unreal Engine) use.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { WebSocketServer } from 'ws';
import { timingSafeEqualString } from './session-manager.mjs';
import { folderOrigin } from './github.mjs';
import { createViews } from './github-views.mjs';
import { createFolderOpener } from './folder-opener.mjs';
import { createFolderBrowser } from './folder-browser.mjs';
import { normalizeAccess } from './access-policy.mjs';
import { NOTES_BODY_LIMIT, createNotesStore } from './notes.mjs';
import { DeviceSignIn } from './device-sign-in.mjs';
import { createAccountEditor } from './accounts.mjs';
import { createOptionalCards } from './optional-cards.mjs';
import { MODES as AUTOSTART_MODES } from './autostart.mjs';
import { ptyRestartProblem } from './pty.mjs';
import { YardArt } from './yard-art.mjs';
import { YardWorlds } from './yard-worlds.mjs';
import { YardPieces } from './yard-pieces.mjs';
import { createWorkshopFinder } from './steam-workshop.mjs';
import { spokenText } from './spoken-text.mjs';
import { MCP_ACTIONS } from './mcp-connect.mjs';

const require = createRequire(import.meta.url);
const API = '/api/v1';
const MAX_BODY = 64 * 1024;
// A reply, and a Docker Agent stop that carries one, is a whole answer, which Claude Code does not clip.
const REPLY_BODY_LIMIT = 1024 * 1024;
const HOOK_BODY_LIMIT = 32 * 1024 * 1024;
const MAX_HOOK_PARAM = 128;
const MAX_WS_PAYLOAD = 1024 * 1024;
// The API explorer (web/api.html) reads the doc itself.
const API_DOC = path.join(path.dirname(require.resolve('../../package.json')), 'docs', 'api.md');
const SLOW_CLIENT_BYTES = 8 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.avif': 'image/avif',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
};

function vendorFiles() {
  const pkgDir = (name) => path.dirname(require.resolve(`${name}/package.json`));
  return {
    '/vendor/xterm/xterm.js': path.join(pkgDir('@xterm/xterm'), 'lib/xterm.js'),
    '/vendor/xterm/xterm.css': path.join(pkgDir('@xterm/xterm'), 'css/xterm.css'),
    '/vendor/xterm/addon-fit.js': path.join(pkgDir('@xterm/addon-fit'), 'lib/addon-fit.js'),
    '/vendor/xterm/addon-web-links.js': path.join(pkgDir('@xterm/addon-web-links'), 'lib/addon-web-links.js'),
    '/vendor/qrcode.mjs': path.join(path.dirname(require.resolve('qrcode-generator')), 'qrcode.mjs'),
    '/vendor/markdown-it.mjs': path.join(pkgDir('markdown-it'), 'dist/browser/markdown-it.esm.min.mjs'),
  };
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://i.ytimg.com; " +
    "connect-src 'self' blob: ws://127.0.0.1:* ws://localhost:*; frame-src https://www.youtube-nocookie.com; " +
    "frame-ancestors vscode-webview: vscode-file:; base-uri 'none'; form-action 'none'",
};

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function readJsonBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return; // drain the rest so the 413 response can be read
      size += chunk.length;
      if (size > max) {
        tooLarge = true;
        chunks.length = 0;
        reject(new HttpError(413, 'request body too large', 'too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new HttpError(400, 'request body must be a JSON object', 'bad_json'));
        } else resolve(parsed);
      } catch {
        reject(new HttpError(400, 'request body is not valid JSON', 'bad_json'));
      }
    });
    req.on('error', reject);
  });
}

function terminalPage(url) {
  const page = url.searchParams.get('page');
  return page && /^[A-Za-z0-9_-]{1,64}$/.test(page) ? page : null;
}

const ENVIRONMENT_SCOPES = new Set(['manager', 'project', 'session', 'launch']);

function environmentResult(environment, method, url, body) {
  const has = (key) => method === 'GET' ? url.searchParams.has(key) : Object.hasOwn(body, key);
  const read = (key) => method === 'GET' ? url.searchParams.get(key) : body[key];
  for (const key of ['shell', 'command', 'args', 'env']) {
    if (has(key)) throw new HttpError(400, 'The environment check cannot run a command.', 'bad_request');
  }
  const scope = read('scope') ?? 'manager';
  if (typeof scope !== 'string' || !ENVIRONMENT_SCOPES.has(scope)) throw new HttpError(400, 'Unknown environment scope.', 'bad_request');
  if (scope === 'manager') {
    if (method === 'POST') return environment.refresh();
    if (!environment.snapshot().checkedAt) environment.refresh();
    return environment.snapshot();
  }
  if (scope === 'launch') return environment.openLaunch({ refresh: method === 'POST' });
  if (scope === 'project') {
    const cwd = read('cwd');
    if (typeof cwd !== 'string' || !cwd.trim()) throw new HttpError(400, 'A working folder is required.', 'cwd_required');
    return environment.openProject(cwd, { refresh: method === 'POST' });
  }
  const id = read('id');
  if (typeof id !== 'string' || !/^[a-f0-9]+$/.test(id)) throw new HttpError(400, 'Session id must be hexadecimal.', 'bad_request');
  const snapshot = environment.openSession(id, { refresh: method === 'POST' });
  if (!snapshot) throw new HttpError(404, `no session with id "${id}"`, 'not_found');
  return snapshot;
}

const hidden = (rel) => rel.split(/[\\/]/).some((part) => part.startsWith('.'));

export const insidePage = (root, real) => real.startsWith(root + path.sep) && !hidden(real.slice(root.length + 1));

export function createManagerServer({
  manager,
  registry,
  usage,
  history,
  /** Each tool's memory files for a working folder, or null where the API offers none. */
  memory = null,
  /** The instruction files each tool loads in a working folder, or null where the API offers none. */
  instructions = null,
  modelStats,
  news = null,
  changelog = null,
  environment = null,
  github = null,
  token,
  host = '127.0.0.1',
  port = 0,
  webDir,
  pageDir = null,
  version = '0.0.0',
  selfUpdate = null,
  extraHosts = [],
  extraOrigins = [],
  remoteAccess = null,
  /** Starting the manager at sign-in, or null where it is not offered. */
  autostart = null,
  /** In-memory when omitted, so a test server never reads the user's notes file. */
  notes = createNotesStore(),
  deviceSignIn = new DeviceSignIn({ token }),
  folderOpener = createFolderOpener({ resolveCwd: (cwd) => manager.resolveCwd(cwd) }),
  folderBrowser = createFolderBrowser({ workshop: createWorkshopFinder() }),
  /** The double-click launcher file for this platform, or null when the package carries none. */
  launcher = null,
  /** @type {(opts: { restart: boolean }) => void} */
  onShutdownRequest = () => {},
  /** Why a manager started from the files on disk could not run a terminal, or null; a stand-in in tests. */
  nextManagerProblem = ptyRestartProblem,
  /** The Yard's art; without a data folder, only a checkout's. */
  yardArt = new YardArt({ webDir }),
  yardWorlds = new YardWorlds(),
  yardPieces = new YardPieces(),
  mcpConnect = null,
  hermes = null,
  heartbeatMs = 30000,
}) {
  let listedProviders = null;
  const accounts = createAccountEditor({
    registry,
    inUse: (providerId, accountId) => [...manager.sessions.values()].some((s) => s.status === 'running' && s.provider.id === providerId && s.account?.id === accountId),
  });
  const optionalCards = createOptionalCards({
    registry,
    inUse: (providerId) => [...manager.sessions.values()].some((s) => s.status === 'running' && s.provider.id === providerId),
  });
  let access = normalizeAccess({ hosts: extraHosts, origins: extraOrigins });
  let policyVersion = 0;
  const headersForAccess = () => ({
    ...SECURITY_HEADERS,
    'Content-Security-Policy': SECURITY_HEADERS['Content-Security-Policy'].replace(
      "connect-src 'self'", ["connect-src 'self'", ...access.hosts.flatMap((authority) => [`ws://${authority}`, `wss://${authority}`])].join(' ')),
  });
  let securityHeaders = headersForAccess();
  const upgradeInfo = () => (selfUpdate ? selfUpdate.describe() : null);
  const startedAt = new Date().toISOString();
  const vendor = vendorFiles();
  let boundPort = port;

  const localHosts = () => [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`];
  const allowedHosts = () => new Set([...localHosts(), ...access.hosts]);
  const isLocalClient = (req) => localHosts().includes(String(req.headers.host || '').toLowerCase());
  const folderOpenerFor = (req) => {
    const opener = folderOpener.describe();
    return isLocalClient(req) ? opener : { ...opener, available: false, reason: 'Only available on the computer running Agent Guild.' };
  };
  const allowedOrigins = () =>
    new Set([`http://127.0.0.1:${boundPort}`, `http://localhost:${boundPort}`, `http://[::1]:${boundPort}`, ...access.origins]);

  /** Blocks DNS-rebinding (Host) and cross-site browser requests (Origin). */
  function checkRequestSource(req) {
    const hostHeader = String(req.headers.host || '').toLowerCase();
    if (!allowedHosts().has(hostHeader)) throw new HttpError(403, 'forbidden host', 'forbidden_host');
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== 'null' && !allowedOrigins().has(origin)) {
      throw new HttpError(403, 'forbidden origin', 'forbidden_origin');
    }
    if (origin === 'null') throw new HttpError(403, 'forbidden origin', 'forbidden_origin');
  }

  function requestToken(req, url, { allowQuery = false } = {}) {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
    if (allowQuery) return url.searchParams.get('token');
    return null;
  }

  function requireAuth(req, url, opts) {
    if (!timingSafeEqualString(requestToken(req, url, opts), token)) {
      throw new HttpError(401, 'missing or invalid API token', 'unauthorized');
    }
  }

  function sendJson(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      ...securityHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  const pageRoot = pageDir ? fs.realpathSync.native(pageDir) : null;
  const webRoot = pageRoot ? fs.realpathSync.native(webDir) : null;
  const webIndex = pageRoot ? fs.realpathSync.native(path.join(webRoot, 'index.html')) : null;

  function pageFile(rel, done) {
    fs.realpath.native(path.join(pageRoot, rel), (err, real) => {
      if (err || !insidePage(pageRoot, real)) return done(null);
      fs.stat(real, (statErr, stat) => done(!statErr && stat.isFile() ? real : null));
    });
  }

  function serveFile(req, res, file, { cache = false, name = file } = {}) {
    const notFound = () => sendJson(res, 404, { error: { code: 'not_found', message: 'not found' } });
    if (!file) return notFound();
    fs.stat(file, (statErr, stat) => {
      if (statErr || !stat.isFile()) return notFound();
      const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}-${policyVersion}"`;
      const headers = {
        ...securityHeaders,
        'Content-Type': MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': cache ? 'public, max-age=3600' : 'no-cache',
        ETag: etag,
      };
      const known = String(req.headers['if-none-match'] || '').split(',').map((tag) => tag.trim());
      if (known.includes(etag) || known.includes('*')) {
        res.writeHead(304, headers);
        return res.end();
      }
      fs.readFile(file, (err, data) => {
        if (err) return notFound();
        res.writeHead(200, { ...headers, 'Content-Length': data.length });
        res.end(data);
      });
    });
  }

  function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw new HttpError(405, 'method not allowed', 'method_not_allowed');
    }
    if (vendor[pathname]) return serveFile(req, res, vendor[pathname], { cache: true });
    if (pathname === '/api.md') return serveFile(req, res, API_DOC);
    let rel;
    try {
      rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
    } catch {
      throw new HttpError(400, 'malformed path', 'bad_path');
    }
    if (rel.includes('\0')) throw new HttpError(404, 'not found', 'not_found');
    if (rel.startsWith('yard/worlds/')) {
      const [skin, name, ...rest] = rel.slice('yard/worlds/'.length).split('/');
      const world = rest.length ? null : yardWorlds.file(skin, name);
      if (!world) throw new HttpError(404, 'not found', 'not_found');
      return serveFile(req, res, world);
    }
    if (rel.startsWith('yard/pieces/')) {
      const [skin, slot, name, ...rest] = rel.slice('yard/pieces/'.length).split('/');
      const piece = rest.length ? null : yardPieces.file(skin, slot, name);
      if (!piece) throw new HttpError(404, 'not found', 'not_found');
      return serveFile(req, res, piece);
    }
    let root = webDir;
    if (rel.startsWith('yard/assets/')) {
      root = yardArt.assetsDir();
      if (!root) throw new HttpError(404, 'The Yard’s art is not installed.', 'not_found');
      rel = rel.slice('yard/assets/'.length);
    }
    const file = path.resolve(root, rel);
    if (file !== root && !file.startsWith(root + path.sep)) {
      throw new HttpError(404, 'not found', 'not_found');
    }
    if (!pageRoot || root !== webDir) return serveFile(req, res, file);
    if (hidden(rel)) throw new HttpError(404, 'not found', 'not_found');
    pageFile(rel, (own) => {
      if (own) return serveFile(req, res, own, { name: rel });
      fs.realpath.native(file, (err, real) => {
        if (!err && (real === webIndex || !insidePage(webRoot, real))) return serveFile(req, res, null);
        fs.stat(file, (statErr, stat) => {
          if ((!statErr && stat.isFile()) || path.extname(rel)) return serveFile(req, res, file);
          pageFile('index.html', (index) => serveFile(req, res, index, { name: 'index.html' }));
        });
      });
    });
  }

  async function handleApi(req, res, url) {
    const route = url.pathname.slice(API.length) || '/';
    const method = req.method;

    if (route === '/health' && method === 'GET') {
      return sendJson(res, 200, { ok: true, name: 'agent-guild', version, pid: process.pid });
    }

    const reportMatch = route.match(/^\/sessions\/([a-f0-9]+)\/(agents|model|tool-session|context|reporting|shells|docker|reply|hook)$/);
    if (reportMatch && method === 'POST') {
      const [, id, kind] = reportMatch;
      const auth = {
        trusted: timingSafeEqualString(requestToken(req, url), token),
        reportToken: req.headers['x-agent-guild-report-token'],
      };
      if (kind === 'hook') {
        // Before the body, which may be large, is read.
        manager.checkReportAuth(id, auth);
        const param = (name) => {
          const value = url.searchParams.get(name);
          if (value !== null && (value.length > MAX_HOOK_PARAM || /\p{Cc}/u.test(value))) {
            throw new HttpError(400, `${name} must be printable and at most ${MAX_HOOK_PARAM} characters`, 'bad_request');
          }
          return value;
        };
        const options = { event: param('event') || null, reporting: param('reporting') };
        const errors = await manager.reportHook(id, await readJsonBody(req, HOOK_BODY_LIMIT), options, auth);
        return sendJson(res, 200, errors.length ? { ok: true, errors } : { ok: true });
      }
      const body = await readJsonBody(req, kind === 'reply' || kind === 'docker' ? REPLY_BODY_LIMIT : MAX_BODY);
      if (kind === 'agents') return sendJson(res, 200, { agent: manager.reportAgent(id, body, auth) });
      if (kind === 'docker') {
        manager.reportDocker(id, body, auth);
        return sendJson(res, 200, { ok: true });
      }
      if (kind === 'model') return sendJson(res, 200, { model: manager.reportModel(id, body, auth) });
      if (kind === 'context') return sendJson(res, 200, { context: manager.reportContext(id, body, auth) });
      if (kind === 'reply') return sendJson(res, 200, { reply: manager.reportReply(id, body, auth) });
      if (kind === 'reporting') return sendJson(res, 200, { reporting: manager.reportHello(id, auth) });
      if (kind === 'shells') {
        manager.reportShell(id, body, auth);
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 200, { toolSessionId: manager.reportToolSession(id, body, auth) });
    }

    if (route === '/hermes/hook' && method === 'POST' && hermes) {
      const reportToken = req.headers['x-agent-guild-report-token'];
      const home = hermes.tokens.account(reportToken);
      if (!home) throw new HttpError(401, 'invalid report token', 'unauthorized');
      const body = await readJsonBody(req, REPLY_BODY_LIMIT);
      // Checked again as it is applied: a token revoked while the body arrived restores nothing.
      if (hermes.tokens.account(reportToken) !== home) throw new HttpError(401, 'invalid report token', 'unauthorized');
      hermes.live.receive(home, body.instance, body.messages);
      return sendJson(res, 200, { ok: true });
    }

    if (route === '/sign-in' && method === 'POST') return sendJson(res, 201, { signIn: deviceSignIn.request() });
    if (route === '/sign-in/poll' && method === 'POST') {
      const { device } = await readJsonBody(req);
      if (typeof device !== 'string') throw new HttpError(400, 'device must be the secret from POST /sign-in', 'bad_request');
      return sendJson(res, 200, { signIn: deviceSignIn.poll(device) });
    }

    requireAuth(req, url);

    if (route === '/sign-in' && method === 'GET') return sendJson(res, 200, { signIn: deviceSignIn.list() });
    const decideSignIn = async (decision) => {
      const { code } = await readJsonBody(req);
      if (typeof code !== 'string') throw new HttpError(400, 'code must be the code the device shows', 'bad_request');
      return sendJson(res, 200, { signIn: decision(code) });
    };
    if (route === '/sign-in/approve' && method === 'POST') return decideSignIn((code) => deviceSignIn.approve(code));
    if (route === '/sign-in/deny' && method === 'POST') return decideSignIn((code) => deviceSignIn.deny(code));

    if (route === '/notes' && method === 'GET') {
      return sendJson(res, 200, { notes: notes.snapshot() });
    }
    if (route === '/notes' && method === 'PUT') {
      const saved = notes.save(await readJsonBody(req, NOTES_BODY_LIMIT));
      broadcast({ type: 'notes.updated', notes: saved });
      return sendJson(res, 200, { notes: saved });
    }

    if (remoteAccess && route === '/remote-access' && method === 'GET') {
      return sendJson(res, 200, { remoteAccess: remoteAccess.snapshot() });
    }
    if (remoteAccess && route === '/remote-access/check' && method === 'POST') {
      return sendJson(res, 200, { remoteAccess: await remoteAccess.check() });
    }
    if (remoteAccess && route === '/remote-access' && method === 'PUT') {
      const operation = remoteAccess.change(await readJsonBody(req));
      return sendJson(res, 202, { remoteAccess: operation });
    }

    if (autostart && route === '/autostart' && method === 'GET') {
      return sendJson(res, 200, { autostart: await autostart.describe() });
    }
    if (autostart && route === '/autostart' && method === 'PUT') {
      const { enabled, mode } = await readJsonBody(req);
      if (mode !== undefined) {
        if (!AUTOSTART_MODES.includes(mode)) throw new HttpError(400, `mode must be one of ${AUTOSTART_MODES.join(', ')}`, 'bad_request');
        return sendJson(res, 200, { autostart: await autostart.setMode(mode) });
      }
      if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false', 'bad_request');
      return sendJson(res, 200, { autostart: await autostart.set(enabled) });
    }

    if (route === '/yard-art' && method === 'GET') return sendJson(res, 200, { yardArt: yardArt.snapshot() });
    if (route === '/yard-art/download' && method === 'POST') return sendJson(res, 202, { yardArt: yardArt.start() });
    if (route === '/yard-art/cancel' && method === 'POST') return sendJson(res, 200, { yardArt: yardArt.cancel() });
    if (route === '/yard-worlds' && method === 'GET') return sendJson(res, 200, { yardWorlds: yardWorlds.snapshot() });
    const yardWorld = route.match(/^\/yard-worlds\/([a-z]+)$/);
    if (yardWorld && method === 'PUT') return sendJson(res, 200, { yardWorlds: await yardWorlds.replace(yardWorld[1], (await readJsonBody(req)).path) });
    if (yardWorld && method === 'DELETE') return sendJson(res, 200, { yardWorlds: await yardWorlds.restore(yardWorld[1]) });
    if (route === '/yard-pieces' && method === 'GET') return sendJson(res, 200, { yardPieces: yardPieces.snapshot() });
    const yardPiece = route.match(/^\/yard-pieces\/([a-z]+)\/([a-z]+)$/);
    if (yardPiece && method === 'PUT') return sendJson(res, 200, { yardPieces: await yardPieces.replace(yardPiece[1], yardPiece[2], (await readJsonBody(req)).path) });
    if (yardPiece && method === 'DELETE') return sendJson(res, 200, { yardPieces: await yardPieces.restore(yardPiece[1], yardPiece[2]) });
    if (route === '/yard/fireworks' && method === 'POST') {
      broadcast({ type: 'yard.fireworks' });
      return sendJson(res, 200, { ok: true, pages: [...eventClients].filter((ws) => !ws.revoked && ws.readyState === ws.OPEN).length });
    }

    if (route === '/info' && method === 'GET') {
      selfUpdate?.refresh().catch(() => {});
      return sendJson(res, 200, {
        name: 'agent-guild',
        version,
        pid: process.pid,
        platform: process.platform,
        startedAt,
        warnings: registry.warnings,
        upgrade: upgradeInfo(),
        launcher,
        folderOpener: folderOpenerFor(req),
        remoteAccess: remoteAccess ? { available: true } : null,
      });
    }
    if (route === '/open-folder' && method === 'POST') {
      const { cwd } = await readJsonBody(req);
      if (!isLocalClient(req)) throw new HttpError(403, 'Only available on the computer running Agent Guild.', 'local_only');
      await folderOpener.open(cwd);
      return sendJson(res, 200, { ok: true });
    }
    if (route === '/folders' && method === 'GET') {
      return sendJson(res, 200, await folderBrowser.list(url.searchParams.get('path') ?? undefined, { extension: url.searchParams.get('files') === 'agworld' ? '.agworld' : null, pieces: ['character', 'companion'].includes(url.searchParams.get('pieces')) ? url.searchParams.get('pieces') : null }));
    }
    if (route === '/folders' && method === 'POST') {
      const { path: parent, name } = await readJsonBody(req);
      return sendJson(res, 201, await folderBrowser.create(parent, name));
    }
    if (route === '/upgrade' && method === 'POST') {
      const session = await manager.upgrade();
      return sendJson(res, 201, { session: session.toJSON() });
    }
    if (route === '/environment' && method === 'GET' && environment) {
      return sendJson(res, 200, await environmentResult(environment, 'GET', url, null));
    }
    if (route === '/environment/refresh' && method === 'POST' && environment) {
      return sendJson(res, 202, await environmentResult(environment, 'POST', url, await readJsonBody(req)));
    }
    if (route === '/providers' && method === 'GET') {
      registry.refreshVersions().catch(() => {});
      return sendJson(res, 200, { providers: registry.list(), revision: registry.revision });
    }
    if (route === '/providers/reload' && method === 'POST') {
      registry.reloadAndRecheck();
      return sendJson(res, 200, { providers: registry.list(), revision: registry.revision, warnings: registry.warnings });
    }
    if (route === '/providers/optional' && method === 'GET') {
      return sendJson(res, 200, { cards: optionalCards.list() });
    }
    const addedMatch = route.match(/^\/providers\/([a-z0-9][a-z0-9_-]{0,31})\/added$/);
    if (addedMatch && (method === 'PUT' || method === 'DELETE')) {
      const id = addedMatch[1];
      if (method === 'PUT') optionalCards.add(id, await readJsonBody(req));
      else optionalCards.remove(id, { revision: url.searchParams.get('revision') });
      return sendJson(res, 200, { providers: registry.list(), revision: registry.revision });
    }
    if (route === '/usage' && method === 'GET') {
      return sendJson(res, 200, { usage: await usage.all() });
    }
    if (route === '/model-stats' && method === 'GET') {
      return sendJson(res, 200, await modelStats.snapshot(manager.list()));
    }
    if (route === '/news' && method === 'GET' && news) {
      return sendJson(res, 200, news.snapshot());
    }
    if (route === '/changelog' && method === 'GET' && changelog) {
      return sendJson(res, 200, changelog.snapshot());
    }
    if (route.startsWith('/github') && github) return handleGitHub(req, res, url, route, method);
    const accountsMatch = route.match(/^\/providers\/([a-z0-9][a-z0-9_-]{0,31})\/accounts(?:\/([a-z0-9][a-z0-9_-]{0,31}))?$/);
    if (accountsMatch) {
      const [, providerId, accountId] = accountsMatch;
      // A change reloads the tools, which broadcasts the new list; the reply reuses that list.
      const changed = (status, { account, dir, changed }) => sendJson(res, status, { account, dir, providers: changed ? listedProviders : registry.list(), revision: registry.revision });
      if (!accountId && method === 'POST') return changed(201, accounts.add(providerId, await readJsonBody(req)));
      if (accountId && method === 'PATCH') return changed(200, accounts.rename(providerId, accountId, await readJsonBody(req)));
      if (accountId && method === 'DELETE') return changed(200, accounts.remove(providerId, accountId, { revision: url.searchParams.get('revision') }));
    }
    const historyMatch = route.match(/^\/providers\/([a-z0-9][a-z0-9_-]{0,31})\/history(\/detail)?$/);
    if (historyMatch && method === 'GET') {
      const provider = registry.get(historyMatch[1]);
      if (!provider) throw new HttpError(404, `unknown provider "${historyMatch[1]}"`, 'unknown_provider');
      if (!provider.history) throw new HttpError(400, `${provider.tool} has no history source configured`, 'history_unsupported');
      const account = registry.account(provider, url.searchParams.get('account'));
      if (historyMatch[2]) return sendJson(res, 200, { detail: await history.detail(provider, account, url.searchParams.get('id'), url.searchParams.get('cursor')) });
      return sendJson(res, 200, { history: await history.list(provider, account, { limit: url.searchParams.get('limit'), cwd: url.searchParams.get('cwd'), query: url.searchParams.get('q') }) });
    }
    const flagsMatch = route.match(/^\/providers\/([a-z0-9][a-z0-9_-]{0,31})\/flags$/);
    if (flagsMatch && method === 'GET') {
      const provider = registry.get(flagsMatch[1]);
      if (!provider) throw new HttpError(404, `unknown provider "${flagsMatch[1]}"`, 'unknown_provider');
      return sendJson(res, 200, await registry.launchFlags(provider));
    }
    const memoryMatch = memory && route.match(/^\/providers\/([a-z0-9][a-z0-9_-]{0,31})\/memory(\/file)?$/);
    if (memoryMatch && method === 'GET') {
      const provider = registry.get(memoryMatch[1]);
      if (!provider) throw new HttpError(404, `unknown provider "${memoryMatch[1]}"`, 'unknown_provider');
      const account = registry.account(provider, url.searchParams.get('account'));
      const cwd = url.searchParams.get('cwd') ?? undefined;
      if (!memoryMatch[2]) return sendJson(res, 200, { memory: await memory.list(provider, account, cwd) });
      return sendJson(res, 200, { file: await memory.read(provider, account, cwd, url.searchParams.get('scope'), url.searchParams.get('path')) });
    }
    const instructionsMatch = instructions && route.match(/^\/providers\/([a-z0-9][a-z0-9_-]{0,31})\/instructions(\/file)?$/);
    if (instructionsMatch && method === 'GET') {
      const provider = registry.get(instructionsMatch[1]);
      if (!provider) throw new HttpError(404, `unknown provider "${instructionsMatch[1]}"`, 'unknown_provider');
      const account = registry.account(provider, url.searchParams.get('account'));
      const cwd = url.searchParams.get('cwd') ?? undefined;
      if (!instructionsMatch[2]) return sendJson(res, 200, { instructions: await instructions.list(provider, account, cwd) });
      return sendJson(res, 200, { file: await instructions.read(provider, account, cwd, url.searchParams.get('index'), url.searchParams.get('path')) });
    }
    const reportingMatch = route.match(/^\/providers\/([a-z0-9][a-z0-9_-]{0,31})\/reporting$/);
    if (reportingMatch && method === 'POST' && manager.sessionHooks) {
      const provider = registry.get(reportingMatch[1]);
      if (!provider) throw new HttpError(404, `unknown provider "${reportingMatch[1]}"`, 'unknown_provider');
      const body = await readJsonBody(req);
      if (body.update === true) {
        try {
          await manager.sessionHooks.update(provider);
        } finally {
          registry.emit('updated');
        }
        return sendJson(res, 200, { provider: registry.describe(provider) });
      }
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false', 'bad_request');
      const muted = hermes && provider.reporting === 'hermes' && !body.enabled ? registry.accountsFor(provider).map((account) => account.home) : [];
      for (const home of muted) hermes.live.mute(home);
      try {
        await manager.sessionHooks.setEnabled(provider, body.enabled);
      } finally {
        for (const home of muted) hermes.live.unmute(home);
        registry.emit('updated');
      }
      return sendJson(res, 200, { provider: registry.describe(provider) });
    }
    const mcpMatch = route.match(/^\/providers\/([a-z0-9][a-z0-9_-]{0,31})\/mcp$/);
    if (mcpMatch && method === 'POST' && mcpConnect) {
      const provider = registry.get(mcpMatch[1]);
      if (!provider) throw new HttpError(404, `unknown provider "${mcpMatch[1]}"`, 'unknown_provider');
      const body = await readJsonBody(req);
      if (typeof body.account !== 'string') throw new HttpError(400, 'account must be an account id', 'bad_request');
      if (!MCP_ACTIONS.includes(body.action)) throw new HttpError(400, `action must be one of ${MCP_ACTIONS.join(', ')}`, 'bad_request');
      if (typeof body.expect !== 'string') throw new HttpError(400, 'expect must be the fingerprint the card showed', 'bad_request');
      const result = await mcpConnect.change(provider, body.account, body.action, body.expect);
      return sendJson(res, 200, { provider: registry.describe(provider), result });
    }
    const multiplexerMatch = route.match(/^\/providers\/([a-z0-9][a-z0-9_-]{0,31})\/multiplexers\/([a-z0-9_-]+)\/(install|update|uninstall)$/);
    if (multiplexerMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const session = await manager.manageMultiplexer(multiplexerMatch[1], multiplexerMatch[2], multiplexerMatch[3], { path: body.path, force: body.force === true });
      return sendJson(res, 201, { session: session.toJSON() });
    }
    if (route === '/companion/install' && method === 'POST') return sendJson(res, 201, { session: manager.installCompanion().toJSON() });
    const installMatch = route.match(/^\/providers\/([a-z0-9][a-z0-9_-]{0,31})\/install$/);
    if (installMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const session = await manager.install(installMatch[1], { force: body.force === true });
      return sendJson(res, 201, { session: session.toJSON() });
    }
    const uninstallMatch = route.match(/^\/providers\/([a-z0-9][a-z0-9_-]{0,31})\/uninstall$/);
    if (uninstallMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const session = manager.uninstall(uninstallMatch[1], body.path, { force: body.force === true });
      return sendJson(res, 201, { session: session.toJSON() });
    }
    if (route === '/sessions' && method === 'GET') {
      await manager.refreshMultiplexers();
      return sendJson(res, 200, { sessions: manager.list() });
    }
    if (route === '/sessions' && method === 'POST') {
      const body = await readJsonBody(req);
      const session = await manager.create(body);
      return sendJson(res, 201, { session: session.toJSON() });
    }
    if (route === '/shutdown' && method === 'POST') {
      // Stopping the manager ends every session but the tmux and herdr ones,
      // so a client must say `force` while any of those is running. The same
      // guard serves every front end.
      const body = await readJsonBody(req);
      // The next manager runs the files on disk. Where node-pty has to be
      // built on this computer and an upgrade replaced that build, it would
      // not start, so this one keeps running and says what to do first.
      const problem = body.restart === true ? nextManagerProblem() : null;
      if (problem) throw new HttpError(409, problem, 'pty_unavailable');
      const running = manager.runningCount();
      if (running > 0 && body.force !== true) {
        const err = new HttpError(409, `${running} session(s) are running; stopping the manager ends them`, 'sessions_running');
        err.running = running;
        throw err;
      }
      // With `restart`, a new manager is started once this one has closed.
      const restart = body.restart === true;
      // Refuse new sessions from this moment, before the shutdown itself
      // runs: a session accepted in between would be ended without warning.
      manager.closing = true;
      sendJson(res, 202, { ok: true, running, restart });
      // Tell every client first, so a second page shows "stopped" rather
      // than "not reachable" when its socket drops.
      broadcast({ type: 'manager.stopping', running, restart });
      setImmediate(() => onShutdownRequest({ restart }));
      return undefined;
    }

    const sessionMatch = route.match(/^\/sessions\/([a-f0-9]+)(\/stop|\/reattach|\/reply|\/replies)?$/);
    if (sessionMatch) {
      const [, id, action] = sessionMatch;
      if (!action && method === 'GET') {
        manager.get(id);
        await manager.refreshMultiplexers();
        return sendJson(res, 200, { session: manager.get(id).toJSON() });
      }
      if (action === '/reply' && method === 'GET') {
        const { reply } = manager.get(id);
        return sendJson(res, 200, { reply: reply && { ...reply, spoken: spokenText(reply.text) } });
      }
      if (action === '/replies' && method === 'GET') {
        const after = url.searchParams.get('after') ?? undefined;
        const rawLimit = url.searchParams.get('limit');
        if (rawLimit !== null && !/^[1-9][0-9]*$/.test(rawLimit)) throw new HttpError(400, 'limit must be an integer from 1 to 100', 'bad_request');
        return sendJson(res, 200, manager.get(id).readReplies({ after, limit: rawLimit === null ? undefined : Number(rawLimit) }));
      }
      if (!action && method === 'PATCH') {
        const body = await readJsonBody(req);
        const session = manager.get(id);
        if (typeof body.name !== 'string' || !body.name.trim()) {
          throw new HttpError(400, 'name must be a non-empty string', 'bad_name');
        }
        session.rename(body.name);
        return sendJson(res, 200, { session: session.toJSON() });
      }
      if (!action && method === 'DELETE') {
        manager.remove(id);
        return sendJson(res, 200, { ok: true });
      }
      if (action === '/stop' && method === 'POST') {
        return sendJson(res, 200, { session: manager.stop(id).toJSON() });
      }
      if (action === '/reattach' && method === 'POST') {
        return sendJson(res, 200, { session: (await manager.reattach(id)).toJSON() });
      }
    }
    throw new HttpError(404, `no route for ${method} ${url.pathname}`, 'not_found');
  }

  const views = github ? createViews(github) : null;

  async function handleGitHub(req, res, url, route, method) {
    const snapshot = () => ({ github: github.snapshot() });
    if (route === '/github' && method === 'GET') return sendJson(res, 200, snapshot());
    if (route === '/github/sign-in' && method === 'POST') {
      await github.startSignIn();
      return sendJson(res, 202, snapshot());
    }
    if (route === '/github/sign-in' && method === 'DELETE') {
      github.cancelSignIn();
      return sendJson(res, 200, snapshot());
    }
    if (route === '/github/clone' && method === 'POST') {
      const body = await readJsonBody(req);
      const session = manager.clone({ account: body.account, repo: body.repo, parent: body.parent });
      return sendJson(res, 201, { session: session.toJSON() });
    }
    if (route === '/github/repos' && method === 'GET') {
      return sendJson(res, 200, await github.allRepos({ refresh: url.searchParams.get('refresh') === '1' }));
    }
    if (route === '/github/origin' && method === 'GET') {
      const folder = manager.resolveCwd(url.searchParams.get('cwd'));
      return sendJson(res, 200, { folder, repo: folderOrigin(folder) });
    }
    const view = route.match(/^\/github\/accounts\/([^/]+)\/repos\/([^/]+)\/([^/]+)\/(issues|actions|pulls|branches|activity)(?:\/([^/]+))?$/);
    if (view) {
      let parts;
      try { parts = view.map((part) => (part === undefined ? part : decodeURIComponent(part))); } catch { throw new HttpError(400, 'repo must be a GitHub repository written as owner/name', 'bad_repo'); }
      const [, id, owner, name, kind, number] = parts;
      if (kind === 'issues' && number === undefined && method === 'GET') {
        return sendJson(res, 200, await views.issues(id, owner, name, { state: url.searchParams.get('state') || 'open' }));
      }
      if (kind === 'issues' && number === undefined && method === 'POST') {
        return sendJson(res, 201, { issue: await views.createIssue(id, owner, name, await readJsonBody(req)) });
      }
      if (kind === 'issues' && number !== undefined && method === 'PATCH') {
        return sendJson(res, 200, { issue: await views.updateIssue(id, owner, name, number, await readJsonBody(req)) });
      }
      if (kind === 'branches' && number === undefined && method === 'GET') return sendJson(res, 200, await views.branches(id, owner, name, { page: url.searchParams.get('page') ?? '1' }));
      if (kind === 'actions' && number === undefined && method === 'GET') return sendJson(res, 200, await views.actions(id, owner, name));
      if (kind === 'pulls' && number === undefined && method === 'GET') return sendJson(res, 200, await views.pulls(id, owner, name));
      if (kind === 'activity' && number === undefined && method === 'GET') return sendJson(res, 200, await views.activity(id, owner, name, { from: url.searchParams.get('since') }));
    }
    const match = route.match(/^\/github\/accounts\/([^/]+)(\/repos|\/ssh)?$/);
    if (match) {
      const [, id, action] = match;
      if (!action && method === 'DELETE') {
        github.signOut(id);
        return sendJson(res, 200, snapshot());
      }
      if (action === '/repos' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, { repo: await github.createRepo(id, body) });
      }
      if (action === '/repos' && method === 'GET') {
        const raw = url.searchParams.get('parent');
        const parent = raw && raw.trim() ? manager.resolveCwd(raw) : null;
        return sendJson(res, 200, { repos: await github.repos(id, { parent, refresh: url.searchParams.get('refresh') === '1' }) });
      }
      if (action === '/ssh' && method === 'POST') {
        return sendJson(res, 200, { account: await github.setupSsh(id) });
      }
    }
    throw new HttpError(404, `no route for ${method} ${url.pathname}`, 'not_found');
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
      checkRequestSource(req);
      if (url.pathname === API || url.pathname.startsWith(API + '/')) await handleApi(req, res, url);
      else serveStatic(req, res, url.pathname);
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500 && !err.logged) console.error('[server]', err);
      if (!res.headersSent) {
        const error = { code: err.code || 'error', message: err.message };
        if (err.running !== undefined) error.running = err.running;
        if (err.pending !== undefined) error.pending = err.pending;
        if (err.target !== undefined) error.target = err.target;
        if (err.notes !== undefined) error.notes = err.notes;
        sendJson(res, status, { error });
      }
    }
  });

  // ---- WebSockets -------------------------------------------------------

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
  const eventClients = new Set();

  const safeSend = (ws, message) => {
    if (ws.revoked || ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > SLOW_CLIENT_BYTES) {
      // The client can reconnect and will receive a fresh snapshot.
      ws.close(4008, 'client too slow');
      return;
    }
    ws.send(JSON.stringify(message));
  };

  const broadcast = (event) => {
    for (const ws of eventClients) safeSend(ws, event);
  };

  /** Send a last event to every events client and wait, briefly, for it to leave. */
  function farewell(event, { timeoutMs = 1000 } = {}) {
    const payload = JSON.stringify(event);
    const sends = [...eventClients]
      .filter((ws) => ws.readyState === ws.OPEN)
      .map((ws) => new Promise((resolve) => ws.send(payload, () => resolve())));
    if (sends.length === 0) return Promise.resolve();
    let timer;
    return Promise.race([
      Promise.all(sends),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]).then(() => clearTimeout(timer));
  }
  manager.on('event', broadcast);
  registry.on('updated', () => {
    listedProviders = registry.list();
    broadcast({ type: 'providers.updated', providers: listedProviders, revision: registry.revision });
  });
  const environmentUpdated = (snapshot) => broadcast({ type: 'environment.updated', environment: snapshot ?? environment.snapshot() });
  environment?.on('updated', environmentUpdated);
  selfUpdate?.on('updated', () => broadcast({ type: 'manager.upgrade', upgrade: upgradeInfo() }));
  news?.on('updated', () => broadcast({ type: 'news.updated' }));
  changelog?.on('updated', () => broadcast({ type: 'changelog.updated' }));
  github?.on('updated', () => broadcast({ type: 'github.updated' }));
  remoteAccess?.on('updated', () => broadcast({ type: 'remote-access.updated' }));
  deviceSignIn.on('updated', () => broadcast({ type: 'sign-in.updated' }));
  yardArt.on('updated', (status) => broadcast({ type: 'yard-art.updated', yardArt: status }));
  yardWorlds.on('updated', (worlds) => broadcast({ type: 'yard-worlds.updated', yardWorlds: worlds }));
  yardPieces.on('updated', (pieces) => broadcast({ type: 'yard-pieces.updated', yardPieces: pieces }));

  function handleEvents(ws, req) {
    eventClients.add(ws);
    const hello = { type: 'hello', version, pid: process.pid, platform: process.platform, startedAt, launcher, folderOpener: folderOpenerFor(req), remoteAccess: remoteAccess ? { available: true } : null, upgrade: upgradeInfo(), yardArt: yardArt.snapshot(), yardWorlds: yardWorlds.snapshot(), yardPieces: yardPieces.snapshot(), sessions: manager.list(), heartbeat: true };
    const notesHello = notes.helloRevision();
    if (notesHello.known) hello.notesRevision = notesHello.revision;
    else hello.notesUnreadable = true;
    safeSend(ws, hello);
    manager.refreshMultiplexers();
    ws.on('close', () => eventClients.delete(ws));
    // A browser cannot see protocol pings, so a page checks that a quiet link is alive with its own.
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      let msg;
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (msg?.type === 'ping') safeSend(ws, { type: 'pong' });
    });
  }

  function handleTerminal(ws, id, page) {
    let session;
    try {
      session = manager.get(id);
    } catch (err) {
      safeSend(ws, { type: 'error', code: 'not_found', message: err.message });
      ws.close(4404, 'session not found');
      return;
    }
    const detach = session.attach((message) => {
      safeSend(ws, message);
      if (message.type === 'removed') ws.close(4410, 'session removed');
    }, { page });
    ws.detachTerminal = detach;
    ws.on('close', detach);
    ws.on('message', (raw, isBinary) => {
      if (isBinary || ws.revoked) return;
      let msg;
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (msg.type === 'input' && msg.idempotencyKey !== undefined) {
        safeSend(ws, { type: 'input-result', idempotencyKey: msg.idempotencyKey, ...session.inputOnce(msg.data, msg.idempotencyKey) });
      } else if (msg.type === 'input' && typeof msg.data === 'string') session.input(msg.data);
      else if (msg.type === 'claim') session.claimSize(page, msg.cols, msg.rows);
      else if (msg.type === 'resize') session.resizeFrom(page, msg.generation, msg.cols, msg.rows);
      else if (msg.type === 'ping') safeSend(ws, { type: 'pong' });
    });
  }

  server.on('upgrade', (req, socket, head) => {
    const reject = (status, text) => {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
      checkRequestSource(req);
      requireAuth(req, url, { allowQuery: true });
    } catch (err) {
      return reject(err.status || 400, err.status === 401 ? 'Unauthorized' : 'Forbidden');
    }
    const termMatch = url.pathname.match(/^\/api\/v1\/sessions\/([a-f0-9]+)\/terminal$/);
    if (url.pathname !== `${API}/events` && !termMatch) return reject(404, 'Not Found');
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.source = { headers: { host: req.headers.host, origin: req.headers.origin } };
      ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('error', () => {});
      if (termMatch) handleTerminal(ws, termMatch[1], terminalPage(url));
      else handleEvents(ws, req);
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* closing */ }
    }
    if (mcpConnect && wss.clients.size) for (const provider of registry.providers) mcpConnect.refresh(provider).catch(() => {});
  }, heartbeatMs);
  heartbeat.unref();

  return {
    server,
    setAccessPolicy(next) {
      access = normalizeAccess(next);
      policyVersion++;
      securityHeaders = headersForAccess();
      for (const ws of wss.clients) {
        try { checkRequestSource(ws.source); } catch {
          ws.revoked = true;
          ws.detachTerminal?.();
          ws.close(4403, 'Remote access changed');
          const timer = setTimeout(() => ws.terminate(), 500);
          timer.unref();
          ws.once('close', () => clearTimeout(timer));
        }
      }
    },
    get port() { return boundPort; },
    get url() { return `http://127.0.0.1:${boundPort}`; },
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          boundPort = server.address().port;
          resolve(boundPort);
        });
      });
    },
    /** @param {{ notice?: object }} [opts] a final event for the events clients */
    async close({ notice } = {}) {
      environment?.off('updated', environmentUpdated);
      deviceSignIn.close();
      if (notice) await farewell(notice);
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
