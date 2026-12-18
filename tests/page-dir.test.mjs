// AGENT_GUILD_PAGE_DIR: the manager serves another page in place of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createManagerServer } from '../src/manager/server.mjs';
import { resolvePageDir, PAGE_DIR_VAR } from '../src/manager/main.mjs';

const webDir = fileURLToPath(new URL('../web', import.meta.url));

function page(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'guild-page-dir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Another page</title>');
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'export const other = true;');
  return dir;
}

async function serve(t, options) {
  const manager = Object.assign(new EventEmitter(), { list: () => [], refreshMultiplexers: async () => {} });
  const registry = Object.assign(new EventEmitter(), { warnings: [] });
  const api = createManagerServer({ manager, registry, token: 't', webDir, ...options });
  await api.listen();
  t.after(() => api.close());
  return (route) => fetch(`${api.url}${route}`);
}

test('another page is served in place of Agent Guild\'s own, and its paths open it', { timeout: 10000 }, async (t) => {
  const get = await serve(t, { pageDir: page(t) });
  const home = await get('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /Another page/);
  assert.match(home.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(await (await get('/assets/app.js')).text(), 'export const other = true;');
  // A place in that page: no file extension, and neither folder holds it.
  assert.match(await (await get('/tools/claude')).text(), /Another page/);
  assert.equal((await get('/assets/missing.js')).status, 404);
  // Nothing outside the two folders is ever read.
  assert.equal((await get('/..%2f..%2fetc%2fpasswd.txt')).status, 404);
  assert.match(await (await get('/..%2f..%2fetc%2fpasswd')).text(), /^(?!root:)/);
});

test('what the other page lacks still comes from Agent Guild', { timeout: 10000 }, async (t) => {
  const get = await serve(t, { pageDir: page(t) });
  assert.equal((await get('/glasses.html')).status, 200);
  assert.equal((await get('/videos.json')).status, 200);
  assert.equal((await get('/api.md')).status, 200);
  assert.equal((await get('/vendor/xterm/xterm.js')).status, 200);
  // The API is untouched: it still needs the token.
  assert.equal((await get('/api/v1/sessions')).status, 401);
  assert.equal((await get('/api/v1/health')).status, 200);
});

test('without a page folder the manager serves its own page, and unknown paths are not found', { timeout: 10000 }, async (t) => {
  const get = await serve(t, {});
  assert.match(await (await get('/')).text(), /<title>Agent Guild<\/title>/);
  assert.equal((await get('/tools/claude')).status, 404);
});

test(`${PAGE_DIR_VAR} must be an absolute folder with an index.html`, (t) => {
  const dir = page(t);
  const warnings = [];
  const warn = (line) => warnings.push(line);
  assert.equal(resolvePageDir(undefined, warn), null);
  assert.equal(resolvePageDir('', warn), null);
  assert.equal(warnings.length, 0);
  assert.equal(resolvePageDir(dir, warn), dir);
  assert.equal(resolvePageDir('relative/page', warn), null);
  assert.match(warnings.at(-1), /must be an absolute path/);
  assert.equal(resolvePageDir(path.join(dir, 'assets'), warn), null);
  assert.match(warnings.at(-1), /has no index\.html/);
  assert.equal(resolvePageDir(path.join(dir, 'nowhere'), warn), null);
  assert.equal(warnings.length, 3);
});
