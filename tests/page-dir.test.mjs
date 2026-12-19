// AGENT_GUILD_PAGE_DIR: the manager serves another page in place of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createManagerServer } from '../src/manager/server.mjs';
import { resolvePage, resolvePageDir, PAGE_DIR_VAR } from '../src/manager/main.mjs';

const webDir = fileURLToPath(new URL('../web', import.meta.url));

function page(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'guild-page-dir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Another page</title>');
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'export const other = true;');
  return dir;
}

function deepFolder(dir) {
  const part = 'd'.repeat(200), dirs = [];
  let parent = dir;
  // Node 22 exceeds the path limit when removing the whole tree from the root.
  // Remove each directory through its parent's short links, deepest first.
  const remove = () => { for (const child of dirs.reverse()) fs.rmSync(child, { recursive: true, force: true }); };
  try {
    for (let depth = 0; depth < 22; depth += 1) {
      const child = path.join(parent, part);
      fs.mkdirSync(child);
      dirs.push(child);
      parent = path.join(parent, `s${depth}`);
      fs.symlinkSync(part, parent);
    }
  } catch (err) {
    remove();
    throw err;
  }
  return { parent, remove };
}

async function serve(t, { pageDir, ...options }) {
  const manager = Object.assign(new EventEmitter(), { list: () => [], refreshMultiplexers: async () => {} });
  const registry = Object.assign(new EventEmitter(), { warnings: [] });
  const web = options.webDir || webDir;
  const page = pageDir ? { root: pageDir, webRoot: fs.realpathSync.native(web), webIndex: fs.realpathSync.native(path.join(web, 'index.html')) } : null;
  const api = createManagerServer({ manager, registry, token: 't', webDir, page, ...options });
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
  assert.equal((await get('/..%2f..%2fetc%2fpasswd.txt')).status, 404);
  assert.equal((await get('/..%2f..%2fetc%2fpasswd')).status, 404);
});

test('a link in the other page that leads outside it is not followed', { timeout: 10000 }, async (t) => {
  const dir = page(t);
  const outside = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'guild-page-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
  fs.writeFileSync(path.join(outside, 'index.html'), 'outside');
  fs.symlinkSync(outside, path.join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.symlinkSync(path.join(dir, 'assets'), path.join(dir, 'inside'), process.platform === 'win32' ? 'junction' : 'dir');
  if (process.platform !== 'win32') fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'leak.txt'));
  const get = await serve(t, { pageDir: dir });
  assert.equal((await get('/linked/secret.txt')).status, 404);
  assert.equal((await get('/leak.txt')).status, 404);
  assert.equal(await (await get('/inside/app.js')).text(), 'export const other = true;');

  if (process.platform === 'win32') return;
  fs.rmSync(path.join(dir, 'index.html'));
  fs.symlinkSync(path.join(outside, 'index.html'), path.join(dir, 'index.html'));
  for (const route of ['/', '/index.html', '/index.html/', '/INDEX.HTML', '/assets%2f..%2findex.html', '/tools/claude']) {
    assert.equal((await get(route)).status, 404, route);
  }
  fs.rmSync(path.join(dir, 'index.html'));
  assert.equal((await get('/')).status, 404);
  assert.equal((await get('/tools/claude')).status, 404);
  assert.equal(await (await get('/assets/app.js')).text(), 'export const other = true;');
  assert.equal((await get('/glasses.html')).status, 200);
});

test('a linked file in the other page keeps the type of the name it was asked for by', { skip: process.platform === 'win32', timeout: 10000 }, async (t) => {
  const dir = page(t);
  fs.mkdirSync(path.join(dir, 'build'));
  fs.writeFileSync(path.join(dir, 'build', 'index-abc123'), '<!doctype html><title>Built page</title>');
  fs.rmSync(path.join(dir, 'index.html'));
  fs.symlinkSync(path.join(dir, 'build', 'index-abc123'), path.join(dir, 'index.html'));
  fs.symlinkSync(path.join(dir, 'assets', 'app.js'), path.join(dir, 'data.json'));
  const get = await serve(t, { pageDir: dir });
  for (const route of ['/', '/index.html', '/tools/claude']) {
    const res = await get(route);
    assert.match(res.headers.get('content-type'), /^text\/html/, route);
    assert.match(await res.text(), /Built page/, route);
  }
  assert.match((await get('/data.json')).headers.get('content-type'), /^application\/json/);
});

test('a page folder that overlaps Agent Guild\'s own does not open its links through the files it lacks', { timeout: 10000 }, async (t) => {
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  const outside = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'guild-page-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
  const links = (dir) => {
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'config.txt'), 'private');
    fs.symlinkSync(outside, path.join(dir, 'linked'), kind);
    fs.symlinkSync(path.join(dir, '.git'), path.join(dir, 'repo'), kind);
    if (process.platform !== 'win32') fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'leak.txt'));
  };
  const refused = async (get, at) => {
    for (const route of ['/linked/secret.txt', '/repo/config.txt', '/leak.txt']) assert.equal((await get(at + route)).status, 404, at + route);
  };

  const same = page(t);
  links(same);
  await refused(await serve(t, { webDir: same, pageDir: same }), '');

  const web = page(t), within = path.join(web, 'custom');
  fs.mkdirSync(within);
  fs.writeFileSync(path.join(within, 'index.html'), '<!doctype html><title>Within</title>');
  links(within);
  const inner = await serve(t, { webDir: web, pageDir: within });
  await refused(inner, '/custom');
  assert.equal(await (await inner('/assets/app.js')).text(), 'export const other = true;');

  const holder = page(t), held = path.join(holder, 'web');
  fs.mkdirSync(held);
  fs.writeFileSync(path.join(held, 'index.html'), '<!doctype html><title>Held</title>');
  fs.writeFileSync(path.join(held, 'icon.txt'), 'icon');
  links(held);
  const outer = await serve(t, { webDir: held, pageDir: holder });
  await refused(outer, '');
  assert.equal(await (await outer('/icon.txt')).text(), 'icon');
});

test('a file whose real path cannot be found is not served from either folder', { timeout: 10000 }, async (t) => {
  const dir = page(t);
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'config.txt'), 'private');
  fs.symlinkSync(path.join(dir, '.git'), path.join(dir, 'repo'), process.platform === 'win32' ? 'junction' : 'dir');
  const get = await serve(t, { webDir: dir, pageDir: dir });
  const native = fs.realpath.native;
  t.after(() => { fs.realpath.native = native; });
  fs.realpath.native = (file, done) => (String(file).includes('repo') ? done(Object.assign(new Error('EIO'), { code: 'EIO' })) : native(file, done));
  assert.equal((await get('/repo/config.txt')).status, 404);
  assert.match(await (await get('/repo/config')).text(), /Another page/);
  assert.equal(await (await get('/assets/app.js')).text(), 'export const other = true;');
  fs.realpath.native = native;

  if (process.platform === 'win32') return;
  const { parent, remove } = deepFolder(dir);
  try {
    fs.mkdirSync(path.join(parent, '.git'));
    fs.writeFileSync(path.join(parent, '.git', 'config.txt'), 'private');
    fs.symlinkSync('.git', path.join(parent, 'repo'));
    const far = await get(`/${path.relative(dir, parent)}/repo/config.txt`);
    assert.equal(far.status, 404);
  } finally {
    remove();
  }
});

test('a page folder replaced by a link after it was accepted is not served, and what it lacks comes only from the folder Agent Guild had', { timeout: 10000 }, async (t) => {
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  const folder = (dir, text) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><title>${text}</title>`);
    fs.writeFileSync(path.join(dir, 'icon.txt'), text);
  };
  const replaced = async (web, own) => {
    const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'guild-page-swap-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const pageDir = path.join(base, 'page'), webFolder = path.join(base, web), other = path.join(base, 'other'), home = path.join(base, 'home');
    folder(pageDir, 'page');
    folder(webFolder, own);
    for (const dir of [other, path.join(other, 'web')]) {
      folder(dir, 'replacement');
      fs.writeFileSync(path.join(dir, 'secret.txt'), 'replacement');
    }
    fs.mkdirSync(home);
    const found = resolvePage(webFolder, { AGENT_GUILD_HOME: home, [PAGE_DIR_VAR]: pageDir }, () => {});
    assert.equal(found.root, pageDir);
    fs.renameSync(pageDir, `${pageDir}-moved`);
    fs.symlinkSync(other, pageDir, kind);
    const get = await serve(t, { webDir: webFolder, page: found });
    for (const route of ['/', '/index.html', '/secret.txt', '/tools/claude']) assert.equal((await get(route)).status, 404, `${web}: ${route}`);
    return get('/icon.txt');
  };
  assert.equal(await (await replaced('web', 'web')).text(), 'web');
  assert.equal((await replaced('page', 'page')).status, 404);
  assert.equal((await replaced(path.join('page', 'web'), 'web')).status, 404);
});

test('hidden files and folders in the other page are not served', { timeout: 10000 }, async (t) => {
  const dir = page(t);
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(dir, '.env.local'), 'SECRET=1');
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'config'), 'private');
  fs.writeFileSync(path.join(dir, 'assets', '.map.json'), 'private');
  fs.symlinkSync(path.join(dir, '.git'), path.join(dir, 'repo'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.mkdirSync(path.join(dir, '.cache', 'public'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.cache', 'public', 'app.js'), 'private');
  fs.symlinkSync(path.join(dir, '.cache', 'public'), path.join(dir, 'public'), process.platform === 'win32' ? 'junction' : 'dir');
  if (process.platform !== 'win32') fs.symlinkSync(path.join(dir, '.env'), path.join(dir, 'env.txt'));
  const get = await serve(t, { pageDir: dir });
  for (const route of ['/.env', '/.env.local', '/.git/config', '/assets/.map.json', '/.missing', '/public/app.js', '/env.txt']) {
    assert.equal((await get(route)).status, 404, route);
  }
  assert.match(await (await get('/repo/config')).text(), /Another page/);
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

test(`${PAGE_DIR_VAR} must be an absolute folder with an index.html that does not hold the data folder`, (t) => {
  const dir = page(t);
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'guild-page-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const warnings = [];
  const warn = (line) => warnings.push(line);
  const resolve = (value, AGENT_GUILD_HOME = home) => resolvePageDir({ AGENT_GUILD_HOME, [PAGE_DIR_VAR]: value }, warn);
  assert.equal(resolvePageDir({ AGENT_GUILD_HOME: home }, warn), null);
  assert.equal(resolve(''), null);
  assert.equal(warnings.length, 0);
  assert.equal(resolve(dir), dir);
  assert.equal(resolve(dir, path.join(dir, 'assets', 'not-made-yet')), null);
  assert.match(warnings.at(-1), /holds Agent Guild's data folder/);
  assert.equal(resolve(dir, dir), null);
  assert.equal(resolve(dir, path.join(dir, 'assets')), null);
  assert.equal(resolve('relative/page'), null);
  assert.match(warnings.at(-1), /must be an absolute path/);
  assert.equal(resolve(path.join(dir, 'assets')), null);
  assert.match(warnings.at(-1), /has no index\.html/);
  assert.equal(resolve(path.join(dir, 'nowhere')), null);
  assert.equal(warnings.length, 6);

  if (process.platform === 'win32') return;
  const link = path.join(home, 'page-link');
  fs.symlinkSync(dir, link);
  assert.equal(resolve(link), dir);
  const dataLink = path.join(home, 'data-link');
  fs.symlinkSync(path.join(dir, 'assets'), dataLink);
  assert.equal(resolve(dir, dataLink), null);
  const volume = '/System/Volumes/Data';
  if (process.platform === 'darwin' && fs.existsSync(volume + dir)) {
    assert.equal(resolve(volume + dir, path.join(dir, 'assets')), null);
    assert.equal(resolve(dir, path.join(volume + dir, 'assets')), null);
    assert.match(warnings.at(-1), /holds Agent Guild's data folder/);
  }

  const relink = (target) => {
    fs.unlinkSync(path.join(dir, 'index.html'));
    fs.symlinkSync(target, path.join(dir, 'index.html'));
    return resolve(dir);
  };
  fs.writeFileSync(path.join(home, 'index.html'), 'outside');
  fs.writeFileSync(path.join(dir, '.index.html'), 'hidden');
  fs.writeFileSync(path.join(dir, 'assets', 'built'), 'inside');
  assert.equal(relink(path.join(home, 'index.html')), null);
  assert.match(warnings.at(-1), /index\.html is a link to a hidden file or out of the folder/);
  assert.equal(relink(path.join(dir, '.index.html')), null);
  assert.equal(relink(path.join(dir, 'assets')), null);
  assert.match(warnings.at(-1), /has no index\.html/);
  assert.equal(relink(path.join(dir, 'missing')), null);
  assert.equal(relink(path.join(dir, 'assets', 'built')), dir);

  assert.equal(resolve(`${dir}${path.sep}missing${path.sep}..`), null);
  assert.match(warnings.at(-1), /cannot be found/);
  const { parent, remove } = deepFolder(dir);
  try {
    const farLink = path.join(home, 'far-link');
    fs.symlinkSync(parent, farLink);
    assert.equal(resolve(dir, farLink), null);
    assert.match(warnings.at(-1), /data folder cannot be found/);
  } finally {
    remove();
  }
});
