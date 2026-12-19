// Session manager entry point. Normally started in the background by
// `agent-guild open`; `agent-guild start` runs it in the foreground.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProviderRegistry } from './providers.mjs';
import { Environment, probePathEnv } from './environment.mjs';
import { SessionManager } from './session-manager.mjs';
import { UsageMonitor } from './usage.mjs';
import { SessionHistory } from './session-history.mjs';
import { AgentMemory } from './agent-memory.mjs';
import { InstructionFiles } from './instruction-files.mjs';
import { ModelStats } from './model-stats.mjs';
import { NewsFeed } from './news.mjs';
import { Changelog } from './changelog.mjs';
import { GitHub } from './github.mjs';
import { createManagerServer, insidePage } from './server.mjs';
import { YardArt } from './yard-art.mjs';
import { YardWorlds } from './yard-worlds.mjs';
import { YardPieces } from './yard-pieces.mjs';
import { loadPty } from './pty.mjs';
import { createNotesStore } from './notes.mjs';
import { createCardNames } from './card-names.mjs';
import { RemoteAccess, loadRemoteAccess } from './remote-access.mjs';
import { SelfUpdate } from './self-update.mjs';
import { addRuntimePaths, resolveBaseEnv, pathReader } from './shell-env.mjs';
import { nativeReporter, writeReportShims } from './report-shims.mjs';
import { HERMES_PLUGIN_COMMIT_VAR, SessionHooks } from './session-hooks.mjs';
import { HermesLive, HermesTokens } from './hermes.mjs';
import { McpConnect, ownServer } from './mcp-connect.mjs';
import { launcherPath, nextManager } from './launch.mjs';
import { createAutostart } from './autostart.mjs';
import { bootSupported, createBootService } from './systemd-service.mjs';
import {
  DEFAULT_HOST,
  PACKAGE_FILE,
  PACKAGE_NAME,
  VERSION,
  COMMIT,
  dataDir,
  dataDirFor,
  ensureDataDir,
  loadOrCreateToken,
  multiplexerStore,
  paths,
  removeRuntimeFile,
  resolvePort,
  writeRuntimeFile,
} from './config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, '../..');

const VERSION_REFRESH_MS = 60 * 60 * 1000;

export const PAGE_DIR_VAR = 'AGENT_GUILD_PAGE_DIR';

export function resolvePageDir(env = process.env, warn = console.warn) {
  const value = env[PAGE_DIR_VAR];
  if (value === undefined || value === '') return null;
  const refuse = (why) => {
    warn(`[manager] ${PAGE_DIR_VAR} is ignored: ${why}. Serving Agent Guild's own page.`);
    return null;
  };
  if (!path.isAbsolute(value)) return refuse('it must be an absolute path');
  let dir, index;
  try {
    dir = fs.realpathSync.native(value);
  } catch {
    return refuse(`${value} cannot be found`);
  }
  try {
    index = fs.realpathSync.native(path.join(dir, 'index.html'));
    if (!fs.statSync(index).isFile()) return refuse(`${dir} has no index.html`);
  } catch {
    return refuse(`${dir} has no index.html`);
  }
  if (!insidePage(dir, index)) return refuse(`${dir}'s index.html is a link to a hidden file or out of the folder`);
  const page = fs.statSync(dir, { bigint: true });
  let data = dataDirFor(env, process.platform);
  while (!fs.existsSync(data) && path.dirname(data) !== data) data = path.dirname(data);
  try {
    data = fs.realpathSync.native(data);
  } catch {
    return refuse(`Agent Guild's data folder cannot be found`);
  }
  for (let at = data, up; ; at = up) {
    const stat = fs.statSync(at, { bigint: true, throwIfNoEntry: false });
    if (stat && stat.dev === page.dev && stat.ino === page.ino) return refuse(`${dir} holds Agent Guild's data folder`);
    up = path.dirname(at);
    if (up === at) break;
  }
  return dir;
}

export function resolvePage(webDir, env = process.env, warn = console.warn) {
  if (!env[PAGE_DIR_VAR]) return null;
  const webRoot = fs.realpathSync.native(webDir);
  const webIndex = fs.realpathSync.native(path.join(webRoot, 'index.html'));
  const root = resolvePageDir(env, warn);
  return root && { root, webRoot, webIndex };
}

/**
 * `version`, `packageFile`, `github` (GitHub's URLs and client id), `autostart`, `boot` and `execPath` (the Node.js whose folders join PATH) stand in for the real ones in tests.
 * `supervised`: started by the Linux boot service, so systemd starts the next manager after a restart.
 */
export async function startManager({ port = resolvePort(), host = DEFAULT_HOST, sessionDefaults, version = VERSION, packageFile = PACKAGE_FILE, hermesPluginCommit = COMMIT || process.env[HERMES_PLUGIN_COMMIT_VAR] || null, github: githubOptions = {}, remoteAccess: remoteOptions = {}, autostart = null, boot, supervised = false, execPath = process.execPath } = {}) {
  // Validate before creating files, processes or timers, so a typo, or a
  // system node-pty cannot run on, fails startup cleanly.
  loadPty();
  const remoteSettings = loadRemoteAccess(paths.remoteAccess);
  ensureDataDir();
  const webDir = path.join(rootDir, 'web');
  const page = resolvePage(webDir);
  const token = loadOrCreateToken();
  const baseEnv = await addRuntimePaths(await resolveBaseEnv(), { execPath });
  const environment = new Environment({ env: baseEnv });
  const remoteAccess = new RemoteAccess({ file: paths.remoteAccess, env: baseEnv, loaded: remoteSettings, ...remoteOptions });
  // The hooks in examples/ call `agent-guild-report` by name; these shims
  // make that name resolve inside every session. Regenerated at each start
  // because the Node.js path can change between runs.
  let shimDir = null;
  try {
    shimDir = writeReportShims({ dir: paths.shims, script: path.join(rootDir, 'bin', 'agent-guild-report.mjs'), native: nativeReporter(rootDir) });
  } catch (err) {
    console.warn(`[manager] could not write the agent-guild-report launchers to ${paths.shims}: ${err.message}; hooks need the command on PATH`);
  }
  const registry = new ProviderRegistry({
    userFile: paths.providers,
    env: baseEnv,
    iconDir: path.join(webDir, 'icons'),
    registryUrl: process.env.AGENT_GUILD_NPM_REGISTRY || undefined,
    checkUpdates: process.env.AGENT_GUILD_NO_UPDATE_CHECK !== '1',
    pathReader: pathReader(process.platform, baseEnv),
  });

  let api;
  const selfUpdate = new SelfUpdate({ pkg: PACKAGE_NAME, version, packageFile, registry, execPath });
  const github = new GitHub({ dir: paths.github, registry, ...githubOptions });
  const hermesTokens = new HermesTokens(paths.hermesTokens);
  const hermesLive = new HermesLive();
  const sessionHooks = new SessionHooks({ registry, dir: paths.reporting, version, hermesTokens, hermesPluginCommit, getApiUrl: () => api.url });
  registry.reportingEnabled = (provider) => sessionHooks.enabled(provider);
  registry.reportingNote = (provider) => sessionHooks.note(provider);
  registry.reportingUpdate = (provider) => sessionHooks.updatable(provider);
  registry.liveFor = (provider, account) => (provider.reporting === 'hermes' && account.home ? hermesLive.live(account.home) : null);
  const pruneHermesTokens = () => {
    const homes = registry.providers.filter((p) => p.reporting === 'hermes').flatMap((p) => p.accounts.map((a) => a.home).filter(Boolean));
    hermesTokens.prune(new Set(homes)).catch((err) => console.error(`[hermes] could not update the report tokens: ${err.code || err.message}`));
  };
  pruneHermesTokens();
  registry.on('updated', pruneHermesTokens);
  const cardNames = createCardNames(paths.cardNames);
  const manager = new SessionManager({
    registry, baseEnv, getApiUrl: () => api.url, sessionDefaults, shimDir, selfUpdate, github, sessionHooks, store: multiplexerStore, cardNames,
  });
  const shownLive = new Map();
  hermesLive.on('changed', (home) => {
    const live = JSON.stringify(hermesLive.live(home));
    if (shownLive.get(home) !== live) {
      shownLive.set(home, live);
      registry.emit('updated');
    }
  });
  const mcpConnect = new McpConnect({ registry, own: ownServer(), prepareAccount: (provider, account) => manager.prepareAccount(provider, account), dir: dataDir() });
  registry.mcpState = (provider) => mcpConnect.describe(provider);
  environment.setSessionLookup((id) => {
    let session;
    try { session = manager.get(id); } catch { return null; }
    return { multiplexer: Boolean(session.multiplexer), spawnCwd: session.cwd, pathEnv: probePathEnv(session.env) };
  });
  manager.on('event', (event) => {
    if (event.type === 'session.removed') environment.forgetSession(event.sessionId);
  });
  const usage = new UsageMonitor({ registry, env: baseEnv });
  const history = new SessionHistory({ registry, env: baseEnv, names: cardNames });
  const memory = new AgentMemory({ env: baseEnv, resolveCwd: (cwd) => manager.resolveCwd(cwd) });
  const instructions = new InstructionFiles({ env: baseEnv, resolveCwd: (cwd) => manager.resolveCwd(cwd) });
  const modelStats = new ModelStats({ registry });
  const news = new NewsFeed({ registry });
  const changelog = new Changelog({ latest: () => selfUpdate.latest });
  // A sign-in entry starts a manager with the default data folder, so one
  // kept elsewhere (as tests do) cannot be given one.
  autostart ??= createAutostart({
    script: path.join(rootDir, 'bin', 'agent-guild.mjs'),
    dataDir: dataDir(),
    log: paths.log,
    getPort: () => api.port,
    unavailable: process.env.AGENT_GUILD_HOME ? 'Not available while AGENT_GUILD_HOME sets the data folder.' : null,
  });
  // The boot service, which starts the next manager after a restart while it is on.
  if (boot === undefined) boot = bootSupported() && !process.env.AGENT_GUILD_HOME ? createBootService({ dataDir: dataDir() }) : null;
  let closing = null;

  const refreshVersions = () => {
    registry.refreshVersions().then(() => sessionHooks.warm(), () => {});
    selfUpdate.refresh().catch(() => {});
  };
  const versionTimer = setInterval(refreshVersions, VERSION_REFRESH_MS);
  versionTimer.unref();

  /**
   * End every session and close the API. With `restart`, a new manager is
   * then started from the package on disk, so it comes up on the version
   * an upgrade installed; clients reconnect to it by themselves. Resolves to
   * the code to exit with, which tells systemd to start a supervised one.
   */
  const shutdown = (reason = 'shutdown', { restart = false } = {}) => {
    if (closing) return closing;
    console.log(`[manager] ${restart ? 'restarting' : 'stopping'} (${reason}); ending ${manager.sessions.size} session(s)`);
    clearInterval(versionTimer);
    hermesLive.close();
    environment.close();
    remoteAccess.close();
    github.close();
    removeRuntimeFile();
    // Sessions end before the API closes, and the last event says whether
    // every process confirmed its exit, so a client can tell a clean stop
    // from a timeout. The manager refuses new sessions meanwhile.
    closing = Promise.all([manager.shutdown(), mcpConnect.close(), registry.close(), sessionHooks.close()]).then(([{ remaining }]) => {
      if (remaining > 0) console.warn(`[manager] ${remaining} session process(es) did not confirm exiting in time`);
      return api.close({ notice: { type: 'manager.stopped', remaining, restart } });
    }).then(() => {
      // Only once the port is released: the successor listens on the same one,
      // the bound one rather than a configured 0, so clients find it again.
      if (!restart) return 0;
      return nextManager({ supervised, boot, port: api.port }).catch((err) => {
        console.error(`[manager] could not start the next manager: ${err.message}`);
        return 0;
      });
    });
    return closing;
  };

  api = createManagerServer({
    manager,
    registry,
    environment,
    usage,
    history,
    memory,
    instructions,
    modelStats,
    news,
    changelog,
    github,
    token,
    host,
    port,
    webDir,
    page,
    version,
    selfUpdate,
    extraHosts: remoteSettings.config.access.hosts,
    extraOrigins: remoteSettings.config.access.origins,
    remoteAccess,
    autostart,
    notes: createNotesStore(paths.notes),
    launcher: launcherPath(),
    yardArt: new YardArt({ webDir, dir: paths.yardArt }),
    yardWorlds: new YardWorlds({ dir: paths.yardWorlds }),
    yardPieces: new YardPieces({ dir: paths.yardPieces }),
    mcpConnect,
    hermes: { tokens: hermesTokens, live: hermesLive },
    onShutdownRequest: ({ restart = false } = {}) => shutdown('requested via API', { restart }).then((code) => process.exit(code)),
  });
  remoteAccess.attach({ apply: (access) => api.setAccessPolicy(access), getTarget: () => api.url });

  try {
    await api.listen();
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      err.message = `port ${port} is already in use. Is another Agent Guild manager running? ` +
        'Set AGENT_GUILD_PORT to use a different port.';
    }
    throw err;
  }
  await hermesTokens.refresh(api.url);
  // Only now: a manager that cannot take its port never runs its shutdown, which is what ends these probes.
  sessionHooks.warm();
  // tmux and herdr cards come back closed, ready to reattach, before the
  // runtime file announces this manager; after listening, since a card's
  // environment names the API's URL.
  await manager.restore();

  writeRuntimeFile({
    pid: process.pid,
    host,
    port: api.port,
    url: api.url,
    version,
    startedAt: new Date().toISOString(),
  });
  console.log(`[manager] Agent Guild ${version} listening on ${api.url} (pid ${process.pid})`);
  refreshVersions();
  autostart.refresh().catch((err) => console.warn(`[manager] could not update the sign-in entry: ${err.message}`));
  return { api, manager, registry, token, shutdown, remoteAccess };
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isEntryPoint()) {
  // Started on Windows through Start-Process, which cannot hand over manager.log.
  if (process.argv.includes('--own-log')) {
    const log = fs.openSync(paths.log, 'a');
    for (const stream of [process.stdout, process.stderr]) {
      stream.write = (chunk, encoding, done) => {
        fs.writeSync(log, chunk);
        (typeof encoding === 'function' ? encoding : done)?.();
        return true;
      };
    }
  }
  // The manager exists to keep sessions alive. An unexpected error in one
  // request or session must not take every other session down with it, so
  // log it and keep serving.
  process.on('uncaughtException', (err) => console.error('[manager] unexpected error:', err));
  process.on('unhandledRejection', (err) => console.error('[manager] unhandled rejection:', err));
  startManager().then(({ shutdown }) => {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(sig, () => shutdown(sig).then(() => process.exit(0)));
    }
  }).catch((err) => {
    console.error(`[manager] failed to start: ${err.message}`);
    process.exit(1);
  });
}
