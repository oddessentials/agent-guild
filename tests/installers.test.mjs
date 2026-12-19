import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pinsFrom } from '../scripts/node-pins.mjs';
import { REPORTER_TARGETS } from '../scripts/build-reporter.mjs';
import { WINDOWS_MODULES } from './package/check-tarball.mjs';

const INSTALL_SH = path.resolve('installers/linux/install.sh');
const ZSH = process.platform === 'win32' ? '' : execFileSync('/bin/sh', ['-c', 'command -v zsh || true'], { encoding: 'utf8' }).trim();
const DASH = process.platform === 'win32' ? '' : execFileSync('/bin/sh', ['-c', 'command -v dash || true'], { encoding: 'utf8' }).trim();
const TOOLS = ['awk', 'basename', 'cp', 'dirname', 'grep', 'mkdir', 'mv', 'readlink', 'rm', 'sed', 'uname'];

test('the Node.js pins take each target archive\'s SHA-256, and a missing target is refused', () => {
  const sums = ['win-x64.zip', 'win-arm64.zip', 'linux-x64.tar.gz', 'linux-arm64.tar.gz', 'darwin-x64.tar.gz', 'darwin-arm64.tar.gz', 'x64.msi']
    .map((tail, i) => `${String(i).repeat(64)}  node-v24.1.0-${tail}`).join('\n');
  const pins = pinsFrom('24.1.0', sums);
  assert.equal(pins.version, '24.1.0');
  assert.equal(pins.archives['win-arm64'], '1'.repeat(64));
  assert.equal(pins.archives['darwin-arm64'], '5'.repeat(64));
  assert.throws(() => pinsFrom('24.1.0', sums.replace(/.*linux-arm64.*\n/, '')), /node-v24\.1\.0-linux-arm64\.tar\.gz/);
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-guild-install-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'path');
  fs.mkdirSync(bin);
  for (const tool of TOOLS) fs.symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(), path.join(bin, tool));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  return { root, home, env: { HOME: home, SHELL: '/bin/bash', PATH: bin } };
}

function download(root, version) {
  const top = path.join(root, `agent-guild-${version}-linux-x64`);
  const pkg = path.join(top, 'agent-guild', 'lib', 'node_modules', '@oddessentials', 'agent-guild');
  fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(top, 'agent-guild', 'bin'));
  fs.symlinkSync(process.execPath, path.join(top, 'agent-guild', 'bin', 'node'));
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@oddessentials/agent-guild', version }));
  const calls = JSON.stringify(path.join(root, 'calls'));
  fs.writeFileSync(path.join(pkg, 'bin', 'agent-guild.mjs'), `import fs from 'node:fs';\nfs.appendFileSync(${calls}, '${version} ' + process.argv.slice(2).join(' ') + '\\n');\n`);
  fs.mkdirSync(path.join(pkg, 'src', 'manager'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'src', 'manager', 'launchers.mjs'), `import fs from 'node:fs';\nfs.appendFileSync(${calls}, '${version} launchers ' + process.argv[1] + '\\n');\n`);
  fs.copyFileSync(INSTALL_SH, path.join(top, 'install.sh'));
  return path.join(top, 'install.sh');
}

const run = (file, args, env) => execFileSync('/bin/sh', [file, ...args], { env, encoding: 'utf8' });
const block = (app) => `# >>> Agent Guild >>>\ncase ":$PATH:" in *":${app}/launcher:"*) ;; *) export PATH="$PATH":"${app}/launcher" ;; esac\n# <<< Agent Guild <<<\n`;
const app = (home) => path.join(home, '.local', 'share', 'agent-guild');
const refreshed = (home, version) => `${version} launchers ${path.join(app(home), 'lib', 'node_modules', '@oddessentials', 'agent-guild', 'src', 'manager', 'launchers.mjs')}\n`;
function userData(home) {
  const dir = path.join(home, '.config', 'agent-guild');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), '{"mine":true}');
  return () => fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
}

test('install.sh installs for the user, with only its launcher folder on PATH, and keeps user data', { skip: process.platform === 'win32' }, (t) => {
  const { root, home, env } = fixture(t);
  const data = userData(home);
  fs.writeFileSync(path.join(home, '.profile'), 'echo mine\n');
  const out = run(download(root, '1.0.0'), [], env);
  assert.match(out, /Agent Guild 1\.0\.0 is installed/);
  assert.match(out, /launcher\/agent-guild"/);
  assert.ok(fs.existsSync(path.join(app(home), 'install.sh')));
  assert.ok(fs.statSync(path.join(app(home), 'launcher')).isDirectory());
  assert.equal(fs.readFileSync(path.join(home, '.profile'), 'utf8'), `echo mine\n\n${block(app(home))}`);
  assert.equal(fs.readFileSync(path.join(root, 'calls'), 'utf8'), refreshed(home, '1.0.0'));
  assert.equal(data(), '{"mine":true}');
});

test('install.sh over an install stops its manager, keeps the tools npm added and writes PATH once', { skip: process.platform === 'win32' }, (t) => {
  const { root, home, env } = fixture(t);
  const data = userData(home);
  run(download(root, '1.0.0'), [], env);
  const app = path.join(home, '.local', 'share', 'agent-guild');
  fs.mkdirSync(path.join(app, 'lib', 'node_modules', '@openai', 'codex'), { recursive: true });
  fs.mkdirSync(path.join(app, 'lib', 'node_modules', '@oddessentials', 'other'), { recursive: true });
  fs.symlinkSync('../lib/node_modules/@openai/codex/bin/codex.js', path.join(app, 'bin', 'codex'));
  fs.writeFileSync(path.join(app, 'lib', 'node_modules', '@oddessentials', 'agent-guild', 'left-over.js'), '');
  run(download(root, '1.1.0'), [], env);
  assert.equal(fs.readFileSync(path.join(root, 'calls'), 'utf8'), `${refreshed(home, '1.0.0')}1.0.0 stop\n${refreshed(home, '1.1.0')}`);
  assert.equal(data(), '{"mine":true}');
  assert.equal(JSON.parse(fs.readFileSync(path.join(app, 'lib', 'node_modules', '@oddessentials', 'agent-guild', 'package.json'), 'utf8')).version, '1.1.0');
  assert.equal(fs.existsSync(path.join(app, 'lib', 'node_modules', '@oddessentials', 'agent-guild', 'left-over.js')), false);
  assert.ok(fs.existsSync(path.join(app, 'lib', 'node_modules', '@openai', 'codex')));
  assert.ok(fs.existsSync(path.join(app, 'lib', 'node_modules', '@oddessentials', 'other')));
  assert.equal(fs.readlinkSync(path.join(app, 'bin', 'codex')), '../lib/node_modules/@openai/codex/bin/codex.js');
  assert.deepEqual(fs.readdirSync(path.dirname(app)), ['agent-guild']);
  assert.equal(fs.readFileSync(path.join(home, '.profile'), 'utf8'), block(app));
});

test('install.sh --uninstall stops the manager, removes the install and its PATH block only, and names the commands it removed', { skip: process.platform === 'win32' }, (t) => {
  const { root, home, env } = fixture(t);
  const data = userData(home);
  fs.writeFileSync(path.join(home, '.bash_profile'), 'echo before\n');
  run(download(root, '1.0.0'), [], env);
  fs.appendFileSync(path.join(home, '.bash_profile'), 'echo after\n');
  const app = path.join(home, '.local', 'share', 'agent-guild');
  for (const name of ['agent-guild', 'agent-guild-report', 'codex']) fs.writeFileSync(path.join(app, 'launcher', name), '');
  const out = run(path.join(app, 'install.sh'), ['--uninstall'], env);
  assert.match(out, /Your Agent Guild data and settings are kept\.\nThese commands installed into its folder were removed with it: codex\n$/);
  assert.equal(fs.readFileSync(path.join(root, 'calls'), 'utf8'), `${refreshed(home, '1.0.0')}1.0.0 stop\n`);
  assert.equal(fs.existsSync(app), false);
  assert.equal(data(), '{"mine":true}');
  assert.equal(fs.readFileSync(path.join(home, '.bash_profile'), 'utf8'), 'echo before\n\necho after\n');
});

function zshInstall(t, setup) {
  const { root, home, env } = fixture(t);
  const zdotdir = path.join(home, '.config', 'zsh');
  fs.mkdirSync(zdotdir, { recursive: true });
  const zsh = { ...env, SHELL: ZSH, ...setup(home, zdotdir) };
  const rc = path.join(fs.existsSync(path.join(home, '.zshenv')) || zsh.ZDOTDIR ? zdotdir : home, '.zshrc');
  fs.writeFileSync(rc, 'alias mine=true\n');
  run(download(root, '1.0.0'), [], zsh);
  const app = path.join(home, '.local', 'share', 'agent-guild');
  fs.writeFileSync(path.join(app, 'launcher', 'agent-guild'), '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(fs.readFileSync(rc, 'utf8'), `alias mine=true\n\n${block(app)}`);
  const interactive = (command) => execFileSync(ZSH, ['-ic', command], { env: zsh, encoding: 'utf8', stdio: 'pipe' }).trim();
  assert.equal(interactive('command -v agent-guild'), path.join(app, 'launcher', 'agent-guild'));
  assert.deepEqual(interactive(`${ZSH} -ic 'print -r -- $PATH'`).split(':').filter((dir) => dir === path.join(app, 'launcher')), [path.join(app, 'launcher')]);
  run(path.join(app, 'install.sh'), ['--uninstall'], zsh);
  assert.equal(fs.readFileSync(rc, 'utf8'), 'alias mine=true\n');
  return home;
}

test('install.sh writes zsh\'s ~/.zshrc when ZDOTDIR is unset, and --uninstall removes only its block', { skip: !ZSH }, (t) => {
  const home = zshInstall(t, () => ({}));
  assert.equal(fs.existsSync(path.join(home, '.config', 'zsh', '.zshrc')), false);
});

test('install.sh writes zsh\'s .zshrc in an exported ZDOTDIR, and --uninstall removes only its block', { skip: !ZSH }, (t) => {
  const home = zshInstall(t, (_, zdotdir) => ({ ZDOTDIR: zdotdir }));
  assert.equal(fs.existsSync(path.join(home, '.zshrc')), false);
});

test('install.sh writes zsh\'s .zshrc in a ZDOTDIR that ~/.zshenv sets without exporting, and --uninstall removes only its block', { skip: !ZSH }, (t) => {
  const home = zshInstall(t, (home, zdotdir) => {
    fs.writeFileSync(path.join(home, '.zshenv'), `ZDOTDIR=${zdotdir}\n`);
    return {};
  });
  assert.equal(fs.existsSync(path.join(home, '.zshrc')), false);
  assert.equal(fs.readFileSync(path.join(home, '.zshenv'), 'utf8'), `ZDOTDIR=${path.join(home, '.config', 'zsh')}\n`);
});

test('install.sh installs nothing when zsh cannot say where its .zshrc is', { skip: !ZSH }, (t) => {
  const { root, home, env } = fixture(t);
  fs.writeFileSync(path.join(home, '.zshenv'), 'exit 3\n');
  assert.throws(() => execFileSync('/bin/sh', [download(root, '1.0.0')], { env: { ...env, SHELL: ZSH }, encoding: 'utf8', stdio: 'pipe' }), /did not say which folder its \.zshrc is in\. Nothing was installed\./);
  assert.equal(fs.existsSync(path.join(home, '.local')), false);
  assert.equal(fs.existsSync(path.join(home, '.zshrc')), false);
});

test('install.sh under dash without SHELL in its environment falls back to .profile, and --uninstall removes the block', { skip: !DASH }, (t) => {
  const { root, home, env } = fixture(t);
  const dash = (file, args) => execFileSync(DASH, [file, ...args], { env: { HOME: env.HOME, PATH: env.PATH }, encoding: 'utf8', stdio: 'pipe' });
  fs.writeFileSync(path.join(home, '.profile'), 'echo mine\n');
  dash(download(root, '1.0.0'), []);
  assert.equal(fs.readFileSync(path.join(home, '.profile'), 'utf8'), `echo mine\n\n${block(app(home))}`);
  dash(path.join(app(home), 'install.sh'), ['--uninstall']);
  assert.equal(fs.readFileSync(path.join(home, '.profile'), 'utf8'), 'echo mine\n');
});

test('the Windows installer stops the manager only once uninstalling is confirmed, and changes no file while anything still runs from the install folder', () => {
  const iss = fs.readFileSync(path.resolve('installers/windows/agent-guild.iss'), 'utf8');
  assert.match(iss, /\nCloseApplications=no\n/, 'Setup would otherwise close and restart processes holding its files, outside StopManager');
  assert.doesNotMatch(iss, /InitializeUninstall/, 'Inno Setup runs it before the confirmation dialog');
  assert.match(iss, /function StopManager: Boolean;[\s\S]*?' stop'[\s\S]*?Result := InstallState\(App\) = INSTALL_GONE;/, 'stopping is confirmed by no process running an installed program from the install folder');
  assert.match(iss, /function OwnedProgram\(const Name: String\): Boolean;\s*begin\s*Result := \(CompareText\(Name, 'node\.exe'\) = 0\) or \(CompareText\(Name, 'agent-guild-start\.exe'\) = 0\) or \(CompareText\(Name, 'OpenConsole\.exe'\) = 0\);/, 'the programs Setup installs: Node.js, the launcher and node-pty\'s console host');
  assert.match(iss, /if OwnedProgram\(ExeName\(Entry\)\) then/, 'only processes with those names are opened');
  assert.match(iss, /Prefix := AddBackslash\(Dir\);[\s\S]*?else if CompareText\(Copy\(Path, 1, Length\(Prefix\)\), Prefix\) = 0 then/, 'a process counts by its image path lying under the install folder');
  assert.doesNotMatch(iss, /powershell/i, 'Windows PowerShell can take half a minute to start');
  assert.match(iss, /CreateToolhelp32Snapshot@kernel32\.dll[\s\S]*QueryFullProcessImageNameW@kernel32\.dll/);
  assert.match(iss, /if Unknown then\s*begin\s*Log\('Process check: unknown'\);\s*Result := INSTALL_UNKNOWN;/, 'a process that cannot be inspected never counts as stopped');
  assert.match(iss, /\nSetupArchitecture=x64\n/, 'the process entry below is laid out for 64-bit Setup');
  assert.match(iss, /TProcessEntry = record\s*dwSize, cntUsage, th32ProcessID, Padding1: DWORD;\s*th32DefaultHeapID: Int64;\s*th32ModuleID, cntThreads, th32ParentProcessID: DWORD;\s*pcPriClassBase: Longint;\s*dwFlags: DWORD;\s*szExeFile: array \[0\.\.259\] of Char;\s*Padding2: DWORD;\s*end;/, 'PROCESSENTRY32W as 64-bit Windows lays it out');
  assert.match(iss, /Entry\.dwSize := 568;/);
  for (const name of ['CreateToolhelp32Snapshot', 'OpenProcess']) assert.match(iss, new RegExp(`function ${name}\\([^)]*\\): NativeInt;`), `${name} returns a pointer-sized handle`);
  assert.match(iss, /function CloseHandle\(Handle: NativeInt\)/);
  for (const call of ['CreateToolhelp32Snapshot', 'Process32FirstW', 'Process32NextW', 'OpenProcess for process', 'QueryFullProcessImageNameW for process']) {
    assert.match(iss, new RegExp(`LogFailure\\('${call}`), `a failed ${call} logs its Windows error`);
  }
  assert.doesNotMatch(iss, /LogFailure\([^;]*\);\s*\n[^\n]*DLLGetLastError/, 'the error is read right after the call that failed');
  assert.match(iss, /function PrepareToInstall[\s\S]*?if StopManager then\s*Result := ''\s*else\s*Result := '[^']+';/, 'Setup stops before changing files');
  assert.match(iss, /if CurUninstallStep = usUninstall then\s*begin\s*if not StopManager then\s*begin\s*SuppressibleMsgBox\([^;]*\);\s*Abort;\s*end;\s*RemoveFromPath/, 'Uninstall stops before removing anything');
  assert.doesNotMatch(iss, /[^e]MsgBox\(/, 'a message box that cannot be suppressed would hold a silent uninstall forever');
});

test('install.sh --uninstall forgets the macOS package receipt in the user\'s home, and only when there is one', { skip: process.platform === 'win32' }, (t) => {
  for (const installed of [true, false]) {
    const { root, home, env } = fixture(t);
    const log = path.join(root, 'pkgutil.log');
    fs.writeFileSync(path.join(env.PATH, 'pkgutil'), `#!/bin/sh\necho "$*" >> '${log}'\n[ "$1" = --forget ] || [ ${installed ? 0 : 1} = 0 ]\n`, { mode: 0o755 });
    run(download(root, '1.0.0'), [], env);
    run(path.join(app(home), 'install.sh'), ['--uninstall'], env);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.deepEqual(calls, [
      `--pkg-info ai.oddessentials.agent-guild --volume ${home}`,
      ...(installed ? [`--forget ai.oddessentials.agent-guild --volume ${home}`] : []),
    ]);
  }
});

test('the macOS package runs the install.sh it carries, then removes its staging folder, and fails and keeps it when installing fails', { skip: process.platform === 'win32' }, (t) => {
  const postinstall = path.resolve('installers/macos/postinstall');
  for (const ok of [true, false]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-guild-postinstall-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const staging = path.join(root, '.local', 'share', 'agent-guild-setup');
    fs.mkdirSync(path.join(staging, 'agent-guild'), { recursive: true });
    const log = path.join(root, 'install.log');
    fs.writeFileSync(path.join(staging, 'install.sh'), `#!/bin/sh\necho "$0 $#" > '${log}'\nexit ${ok ? 0 : 3}\n`, { mode: 0o755 });
    let failed = false;
    try { execFileSync('/bin/sh', [postinstall, path.join(root, 'agent-guild.pkg'), staging, '/', '/'], { stdio: 'pipe' }); } catch { failed = true; }
    assert.equal(fs.readFileSync(log, 'utf8'), `${path.join(staging, 'install.sh')} 0\n`);
    assert.equal(failed, !ok);
    assert.equal(fs.existsSync(staging), !ok);
  }
});

test('the macOS build stops before touching a keychain when signing credentials are missing, and names only the missing ones', { skip: process.platform === 'win32' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-guild-macos-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const log = path.join(root, 'security.log');
  fs.writeFileSync(path.join(root, 'security'), `#!/bin/sh\necho "$@" >> '${log}'\n`, { mode: 0o755 });
  const env = { PATH: `${root}:${process.env.PATH}`, APPLE_DEVELOPER_ID_APPLICATION_P12: 'sentinel-p12', APPLE_DEVELOPER_ID_INSTALLER_P12: '', APPLE_P12_PASSWORD: 'sentinel-password', ASC_KEY_ID: 'sentinel-key-id' };
  const result = spawnSync('/bin/bash', [path.resolve('installers/macos/build.sh'), '1.0.0', root, root], { env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'These signing credentials are missing: APPLE_DEVELOPER_ID_INSTALLER_P12 APPLE_NOTARY_KEY_P8 ASC_ISSUER_ID\n');
  assert.doesNotMatch(result.stdout + result.stderr, /sentinel/);
  assert.equal(fs.existsSync(log), false);
});

function macosBuild(t, plans) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-guild-macos-sign-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  for (const arch of ['arm64', 'x64']) {
    const top = path.join(root, 'stage', `agent-guild-1.0.0-macos-${arch}`, 'agent-guild');
    fs.mkdirSync(path.join(top, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(top, 'bin', 'node'), '', { mode: 0o755 });
    fs.writeFileSync(path.join(top, 'pty.node'), '');
  }
  const fake = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const planned = (name) => {
    fs.writeFileSync(path.join(root, `${name}.plan`), `${(plans[name] || []).join('\n')}\n`);
    return `echo "$*" >> '${root}/${name}.log'\nn=$(($(wc -l < '${root}/${name}.log')))\nline=$(sed -n "$n"p '${root}/${name}.plan')\n[ -n "$line" ] || exit 0\necho "\${line#* }" | tr '|' '\\n' >&2\nexit "\${line%% *}"`;
  };
  fake('codesign', `case "$1" in --force) ;; -d) echo '<plist/>'; exit 0 ;; *) exit 0 ;; esac\n${planned('codesign')}`);
  fake('productbuild', planned('productbuild'));
  fake('security', `[ "$1" != find-identity ] || printf '%s\\n' '  1) AA "Developer ID Application: Test (TEAM)"' '  2) BB "Developer ID Installer: Test (TEAM)"'`);
  fake('openssl', 'echo 00');
  fake('file', 'echo Mach-O 64-bit executable');
  fake('pkgbuild', ':');
  fake('xcrun', `echo "$*" >> '${root}/xcrun.log'\n[ "$1 $2" != 'notarytool submit' ] || echo '{}'`);
  fake('plutil', 'cat > /dev/null\necho Accepted');
  fake('pkgutil', `echo 'Developer ID Installer: Test (TEAM)'`);
  fake('spctl', `echo 'source=Notarized Developer ID'`);
  fake('sleep', `echo "$*" >> '${root}/sleep.log'`);
  const env = { PATH: `${bin}:${process.env.PATH}`, APPLE_DEVELOPER_ID_APPLICATION_P12: 'c2lnbg==', APPLE_DEVELOPER_ID_INSTALLER_P12: 'c2lnbg==', APPLE_P12_PASSWORD: 'p', APPLE_NOTARY_KEY_P8: 'k', ASC_KEY_ID: 'K', ASC_ISSUER_ID: 'I' };
  const result = spawnSync('/bin/bash', [path.resolve('installers/macos/build.sh'), '1.0.0', path.join(root, 'stage'), path.join(root, 'out')], { env, encoding: 'utf8' });
  const calls = (name) => (fs.existsSync(path.join(root, `${name}.log`)) ? fs.readFileSync(path.join(root, `${name}.log`), 'utf8').trim().split('\n') : []);
  return { status: result.status, stderr: result.stderr, calls };
}

const UNAVAILABLE = 'pty.node: The timestamp service is not available.';
const MISSING = 'productbuild: CMS signature encoding failed: A timestamp was expected but was not found. (-67882)';
const OTHER = 'pty.node: errSecInternalComponent';
const fails = (status, ...lines) => `${status} ${lines.join('|')}`;

test('the macOS build signs again when Apple\'s timestamp service refuses a file, the Node.js or the package, and still asks for a timestamp', { skip: process.platform === 'win32' }, (t) => {
  const { status, stderr, calls } = macosBuild(t, { codesign: [fails(1, 'pty.node: replacing existing signature', UNAVAILABLE), '', fails(1, MISSING), ''], productbuild: [fails(1, MISSING), ''] });
  assert.equal(status, 0, stderr);
  assert.deepEqual(calls('codesign').map((call) => call.split(' ').at(-1).split('/').slice(-1)[0]), ['pty.node', 'pty.node', 'node', 'node', 'pty.node', 'node']);
  assert.equal(calls('productbuild').length, 3);
  for (const call of [...calls('codesign'), ...calls('productbuild')]) assert.match(call, / --timestamp /);
  assert.deepEqual(calls('sleep'), ['60', '60', '60']);
  assert.ok(stderr.includes(UNAVAILABLE) && stderr.includes(MISSING), 'each refusal is shown');
  assert.equal(calls('xcrun').filter((call) => call.startsWith('notarytool submit')).length, 2);
});

test('the macOS build gives up when Apple\'s timestamp service refuses the same signature every time, and fails with the last try\'s status', { skip: process.platform === 'win32' }, (t) => {
  for (const tool of ['codesign', 'productbuild']) {
    const { status, stderr, calls } = macosBuild(t, { [tool]: [...Array(4).fill(fails(2, UNAVAILABLE)), fails(9, UNAVAILABLE)] });
    assert.equal(status, 9);
    assert.equal(calls(tool).length, 5);
    assert.deepEqual(calls('sleep'), ['60', '60', '60', '60']);
    assert.match(stderr, new RegExp(`Apple's timestamp service was not available to ${tool} in 5 tries\\.\\n`));
    assert.deepEqual(calls('xcrun'), [], 'nothing is sent to be notarized');
  }
});

test('the macOS build does not sign again after any other failure, even one that mentions the timestamp service, and fails with the tool\'s status', { skip: process.platform === 'win32' }, (t) => {
  const cases = [
    ['codesign', [OTHER]],
    ['productbuild', ['productbuild: error: Could not find appropriate signing identity for "Developer ID Installer: Test (TEAM)".']],
    ['codesign', [UNAVAILABLE, OTHER]],
    ['codesign', ['pty.node: The timestamp service is not available. errSecInternalComponent']],
  ];
  for (const [tool, lines] of cases) {
    const { status, stderr, calls } = macosBuild(t, { [tool]: [fails(7, ...lines)] });
    assert.equal(status, 7);
    assert.equal(calls(tool).length, 1);
    assert.deepEqual(calls('sleep'), []);
    for (const line of lines) assert.ok(stderr.includes(line), 'the tool\'s own error is shown');
    assert.doesNotMatch(stderr, /Apple's timestamp service/);
    assert.deepEqual(calls('xcrun'), [], 'nothing is sent to be notarized');
  }
});

test('only installer jobs in the release-signing environment get Apple or Azure credentials, and none runs on a self-hosted runner', () => {
  const workflow = fs.readFileSync(path.resolve('.github/workflows/installers.yml'), 'utf8');
  const jobs = workflow.slice(workflow.indexOf('\njobs:\n')).split(/\n(?=  [a-z-]+:\n)/).slice(1);
  assert.deepEqual(jobs.map((text) => text.match(/^  ([a-z-]+):/)[1]), ['windows', 'linux', 'macos', 'windows-install', 'linux-install', 'macos-install']);
  for (const text of jobs) {
    const name = text.match(/^  ([a-z-]+):/)[1];
    if (/secrets\.|vars\.(AZURE|ASC)_/.test(text)) assert.match(text, /\n    environment: release-signing\n/, `${name} uses credentials outside release-signing`);
    if (name !== 'macos') assert.doesNotMatch(text, /secrets\./, `${name} gets secrets`);
    assert.doesNotMatch(text, /self-hosted/, `${name} runs on a self-hosted runner`);
  }
  assert.match(jobs[2], /runs-on: macos-latest/);
  assert.match(jobs[5], /- \{ os: macos-latest, arch: arm64 \}\n\s+- \{ os: macos-15-intel, arch: x64 \}/);
});

test('the Windows install test gives each operation 3 minutes, refuses to install over a running install, and reports what it left running', () => {
  const workflow = fs.readFileSync(path.resolve('.github/workflows/installers.yml'), 'utf8');
  const job = workflow.slice(workflow.indexOf('\n  windows-install:\n'), workflow.indexOf('\n  linux-install:\n'));
  assert.match(job, /name: Install, run, reinstall and uninstall\n\s+shell: pwsh\n\s+timeout-minutes: 15\n/, 'a step that outlives its script fails and keeps its log');
  assert.match(job, /Start-ThreadJob[\s\S]*TotalSeconds -lt 180/);
  for (const name of ['smoke test', 'open', 'reinstall over the running manager', 'uninstall']) assert.match(job, new RegExp(`& \\$op '${name}' \\{`), `${name} is not bounded`);
  assert.match(job, /& \$op 'reinstall while the install''s Node\.js runs' \{ & \$install 7 \}/);
  assert.match(job, /\$console = Join-Path \$package "node_modules\\node-pty\\prebuilds\\win32-\$want\\conpty\\OpenConsole\.exe"\n\s+if \(-not \(Test-Path -LiteralPath \$console\)\) \{ throw "[^"]+" \}\n\s+\$holder = Start-Process -FilePath \$console -ArgumentList '--headless', '--', 'cmd\.exe', /, 'the console host node-pty bundles inside the package runs, hosting a shell, as a session leaves it');
  assert.match(job, /& \$op 'reinstall while a session''s console host runs' \{ & \$install 7 \}/);
  assert.match(job, /& \$op 'uninstall while a session''s console host runs' \{[\s\S]*?wait-process\.ps1 -Process \$un -Name 'Uninstall'[\s\S]*?\}\n\s+if \(-not \(Test-Path \(Join-Path \$package 'ci-untouched'\)\) -or -not \(& \$onPath \$launcher\)\)/, 'Uninstall refuses while it runs');
  assert.match(job, /\$ids = @\(\[uint32\]\$holder\.Id\)\n\s+do \{[\s\S]*?\} while \(\$more\)\n\s+foreach \(\$id in \$ids\) \{ Stop-Process -Id \$id -Force -ErrorAction SilentlyContinue \}\n\s+foreach \(\$id in \$ids\) \{ \$p = Get-Process -Id \$id -ErrorAction SilentlyContinue; if \(\$p\) \{ \$p\.WaitForExit\(10000\) \| Out-Null \} \}/, 'the console host\'s shell and ping are stopped and waited for with it');
  assert.match(job, /& \$annotate error 'Processes from this test still run'/);
  assert.doesNotMatch(job, /Start-Process -Wait/, 'Start-Process -Wait waits for every descendant of Setup, without limit');
  assert.match(job, /\$run = Start-Process -PassThru -FilePath \$setup[^\n]*\n[^\n]*\n\s+\$code = \.\/tests\/package\/wait-process\.ps1 -Process \$run -Name 'Setup' -Seconds 150 -Log \$log\n\s+if \(\$code -ne \$expect\)/, 'Setup is waited for by its own process, bounded, with its live log kept on timeout');
  assert.match(job, /\$un = Start-Process -PassThru -FilePath \(Join-Path \$app 'unins000\.exe'\)[^\n]*\n\s+\.\/tests\/package\/wait-process\.ps1 -Process \$un -Name 'Uninstall' -Seconds 150/);
});

// The CI step runs under pwsh, and the wait must come back the moment the process exits, whatever it leaves behind.
const pwsh = process.platform === 'win32' && (() => { try { return execFileSync('where.exe', ['pwsh'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim(); } catch { return null; } })();
const waitScript = path.resolve('tests/package/wait-process.ps1');
const runPwsh = (body) => {
  const started = Date.now();
  try {
    const stdout = execFileSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', body], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    return { code: 0, stdout, seconds: (Date.now() - started) / 1000 };
  } catch (err) {
    return { code: err.status, stdout: `${err.stdout}${err.stderr}`, seconds: (Date.now() - started) / 1000 };
  }
};

test('wait-process.ps1 leaves alone an older process that carries the stuck one\'s id as its parent', { skip: !pwsh && 'needs pwsh on Windows' }, () => {
  const stuck = runPwsh(`$decoy = Start-Process -PassThru -WindowStyle Hidden -FilePath ping.exe -ArgumentList '-n 90 127.0.0.1'
    $p = Start-Process -PassThru -WindowStyle Hidden -FilePath ping.exe -ArgumentList '-n 90 127.0.0.1'
    function Get-CimInstance {
      CimCmdlets\\Get-CimInstance @args | ForEach-Object {
        if ($_.ProcessId -eq $decoy.Id) { $_ | Select-Object Name, ProcessId, @{ n = 'ParentProcessId'; e = { [uint32]$p.Id } }, CreationDate, CommandLine } else { $_ }
      }
    }
    try { & '${waitScript}' -Process $p -Name 'Setup' -Seconds 2 } catch { "thrown: $($_.Exception.Message)" }
    Start-Sleep -Seconds 1
    "stuck=$($p.Id) alive=$([bool](Get-Process -Id $p.Id -ErrorAction SilentlyContinue))"
    "decoy=$($decoy.Id) alive=$([bool](Get-Process -Id $decoy.Id -ErrorAction SilentlyContinue))"
    Stop-Process -Id $decoy.Id -Force -ErrorAction SilentlyContinue`);
  assert.equal(stuck.code, 0, stuck.stdout);
  const [, stuckId] = stuck.stdout.match(/stuck=(\d+) alive=False/) || [];
  const [, decoyId] = stuck.stdout.match(/decoy=(\d+) alive=True/) || [];
  assert.ok(stuckId, `the stuck process was stopped: ${stuck.stdout}`);
  assert.ok(decoyId, `the older process was left running: ${stuck.stdout}`);
  assert.match(stuck.stdout, new RegExp(`processes under Setup\\r?\\n\\s+PING\\.EXE ${stuckId}, parent \\d+`, 'i'), 'the stuck process is listed first');
  assert.doesNotMatch(stuck.stdout, new RegExp(`PING\\.EXE ${decoyId}, parent`, 'i'), 'the older process is not listed under it');
});

test('wait-process.ps1 returns the exit code once the process exits though a descendant keeps running, and fails a stuck process within its limit', { skip: !pwsh && 'needs pwsh on Windows' }, () => {
  const script = waitScript, run = runPwsh;
  // cmd exits with 7 at once and leaves a ping of its own running for 40 s.
  const exited = run(`$p = Start-Process -PassThru -WindowStyle Hidden -FilePath cmd.exe -ArgumentList '/d /c "start /b ping -n 40 127.0.0.1 > nul & exit /b 7"'
    $code = & '${script}' -Process $p -Name 'cmd' -Seconds 30
    $ping = @(Get-CimInstance Win32_Process -Filter "Name='PING.EXE'" | Where-Object { $_.ParentProcessId -eq $p.Id })
    $ping | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
    "code=$code descendant=$($ping.Count)"`);
  assert.equal(exited.code, 0, exited.stdout);
  assert.match(exited.stdout, /code=7 descendant=1/, 'the exit code is the process\'s own, and its descendant was still running');
  assert.ok(exited.seconds < 20, `returned after ${exited.seconds} s, not when the descendant ended`);
  // A process that never exits within the limit: the live log and the processes under it are printed, and it is stopped.
  const log = path.join(os.tmpdir(), `agent-guild-wait-${process.pid}.log`);
  fs.writeFileSync(log, 'setup line one\nsetup line two\n');
  const stuck = run(`$p = Start-Process -PassThru -WindowStyle Hidden -FilePath ping.exe -ArgumentList '-n 90 127.0.0.1'
    try { & '${script}' -Process $p -Name 'Setup' -Seconds 2 -Log '${log}' } catch { "thrown: $($_.Exception.Message)" }
    Start-Sleep -Seconds 1
    "alive=$([bool](Get-Process -Id $p.Id -ErrorAction SilentlyContinue))"`);
  fs.rmSync(log, { force: true });
  assert.equal(stuck.code, 0, stuck.stdout);
  assert.match(stuck.stdout, /Setup \(pid \d+\) did not exit within 2 s\./);
  assert.match(stuck.stdout, /setup line two/, 'the live log is printed');
  assert.match(stuck.stdout, /processes under Setup\r?\n\s+PING\.EXE \d+, parent \d+/i, 'the processes under it are printed');
  assert.match(stuck.stdout, /thrown: Setup did not exit within 2 s\./);
  assert.match(stuck.stdout, /alive=False/, 'the stuck process was stopped');
  assert.ok(stuck.seconds < 20, `failed after ${stuck.seconds} s`);
});

test('a pull request packs and tests CI\'s unsigned launcher, and a release packs only the launcher sign.yml signed', () => {
  const ci = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
  const sign = fs.readFileSync(path.resolve('.github/workflows/sign.yml'), 'utf8');
  const ciJob = (name) => ci.match(new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z-]+:\\n|$)`))[1];
  assert.match(ciJob('launcher'), /node scripts\/build-windows-launcher\.mjs x64 arm64[\s\S]*name: windows-launcher\n\s+path: bin\/windows\/\n\s+if-no-files-found: error/);
  assert.match(ciJob('pack'), /needs: \[launcher, reporter\]\n/);
  assert.match(ciJob('pack'), /name: windows-launcher\n\s+path: bin\/windows\n[\s\S]*bin\/windows\/\*\) cp "\$RUNNER_TEMP\/windows-modules\/upstream\/\$rel"[\s\S]*cp "\$RUNNER_TEMP\/windows-modules\/\$rel" "\$rel"[\s\S]*--upstream/, 'a release replaces CI\'s launcher with the signed one and compares it with sign.yml\'s own unsigned build');
  assert.match(ciJob('test'), /needs: \[[^\]]*launcher, reporter\]/);
  assert.match(ciJob('test'), /if: runner\.os == 'Windows'\n\s+uses: actions\/download-artifact@\S+ # \S+\n\s+with:\n\s+name: windows-launcher\n\s+path: bin\/windows\n/);
  assert.match(sign, /run: node scripts\/build-windows-launcher\.mjs x64 arm64\n[\s\S]*check-tarball\.mjs --windows-modules[\s\S]*-like 'bin\/windows\/\*'[\s\S]*"upstream\/\$rel"/);
});

test('CI builds and tests every platform\'s hook reporter, packs each executable, and a release signs the Windows ones', () => {
  const ci = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
  const sign = fs.readFileSync(path.resolve('.github/workflows/sign.yml'), 'utf8');
  const ciJob = (name) => ci.match(new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z-]+:\\n|$)`))[1];
  const reporter = ciJob('reporter');
  assert.match(reporter, /rustup target add \$\{\{ matrix\.targets \}\}\n\s+- run: cargo test --locked --manifest-path native\/report\/Cargo\.toml\n\s+- run: node scripts\/build-reporter\.mjs \$\{\{ matrix\.builds \}\}\n[\s\S]*name: reporter-\$\{\{ matrix\.artifact \}\}\n\s+path: bin\/native\/\n\s+if-no-files-found: error/);
  const rows = [...reporter.matchAll(/builds: ([a-z0-9 -]+), targets: ([a-z0-9_ -]+) \}/g)];
  assert.deepEqual(rows.flatMap(([, builds]) => builds.split(' ')).sort(), Object.keys(REPORTER_TARGETS).sort(), 'every build the manager looks for');
  for (const [, builds, targets] of rows) assert.deepEqual(targets.split(' '), builds.split(' ').map((build) => REPORTER_TARGETS[build]), 'with the Rust target each build needs');
  assert.match(ciJob('pack'), /pattern: reporter-\*\n\s+path: bin\/native\n\s+merge-multiple: true\n\s+- run: chmod \+x bin\/native\/\*\/agent-guild-report\n/, 'artifacts lose file modes');
  assert.match(ciJob('pack'), /bin\/native\/\*\|bin\/windows\/\*\) cp "\$RUNNER_TEMP\/windows-modules\/upstream\/\$rel"/, 'a release compares the signed reporter with sign.yml\'s own unsigned build');
  assert.match(ciJob('test'), /name: reporter-\$\{\{ runner\.os == 'Windows' && 'windows' \|\| runner\.os == 'macOS' && 'macos' \|\| 'linux' \}\}\n\s+path: bin\/native\n/);
  assert.doesNotMatch(ciJob('linux'), /reporter|bin\/native/, 'the Linux gate runs its hooks through the Node.js reporter');
  assert.match(sign, /run: node scripts\/build-reporter\.mjs win32-x64 win32-arm64\n[\s\S]*check-tarball\.mjs --windows-modules[\s\S]*-like 'bin\/native\/\*'[\s\S]*"upstream\/\$rel"/);
  for (const build of ['win32-x64', 'win32-arm64']) assert.ok(WINDOWS_MODULES.includes(`bin/native/${build}/agent-guild-report.exe`), `the release signs the ${build} reporter`);
});

const GNU_SHA256SUM = process.platform !== 'win32' && /GNU/.test(execFileSync('/bin/sh', ['-c', 'sha256sum --version 2>/dev/null || true'], { encoding: 'utf8' }));
const RELEASE_YML = fs.readFileSync(path.resolve('.github/workflows/release.yml'), 'utf8');
const job = (name) => RELEASE_YML.match(new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z-]+:\\n|$)`))[1];

test('a release builds and tests the installers for its planned version before npm or a public release can have it', () => {
  assert.match(job('installers'), /needs: \[plan, ci\]\n[\s\S]*uses: \.\/\.github\/workflows\/installers\.yml\n    secrets: inherit\n    with:\n      version: \$\{\{ needs\.plan\.outputs\.version \}\}/);
  assert.match(job('draft'), /needs: \[plan, ci, installers\]/);
  assert.match(job('publish'), /needs: \[plan, ci, draft\]/);
  assert.match(job('release'), /needs: \[plan, publish\]/);
  for (const name of ['installers', 'draft', 'publish', 'release']) assert.doesNotMatch(job(name), /^    if:/m, `${name} runs only when what it needs succeeded`);
});

const INSTALLERS = ['agent-guild-windows-setup.exe', 'agent-guild-linux-x64.tar.gz', 'agent-guild-linux-arm64.tar.gz', 'agent-guild-macos-arm64.pkg', 'agent-guild-macos-x64.pkg'];

function draftRun(t, { missing = null, altered = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-guild-draft-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, 'work');
  const release = path.join(root, 'release');
  const bin = path.join(root, 'bin');
  for (const dir of [work, release, bin]) fs.mkdirSync(dir);
  const version = '1.20.0';
  const art = 'yard-art-0123.tar.gz';
  fs.writeFileSync(path.join(work, art), 'art');
  const sha = execFileSync('sha256sum', [art], { cwd: work, encoding: 'utf8' }).split(' ')[0];
  fs.mkdirSync(path.join(root, 'package', 'web', 'yard'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package', 'web', 'yard', 'art.json'), JSON.stringify({ archive: { name: art, url: `https://github.com/o/r/releases/download/v${version}/${art}`, sha256: sha } }));
  execFileSync('tar', ['-czf', path.join(work, `oddessentials-agent-guild-${version}.tgz`), '-C', root, 'package']);
  execFileSync('/bin/sh', ['-c', 'sha256sum -- *.tgz yard-art-*.tar.gz > SHA256SUMS'], { cwd: work });
  fs.writeFileSync(path.join(work, 'notes.md'), 'notes');
  const installers = INSTALLERS;
  for (const name of installers) if (name !== missing) fs.writeFileSync(path.join(work, name), name);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh
echo "$*" >> "$GH_LOG"
case "$1 $2" in
  "release view") exit 1 ;;
  "release create"|"release upload") shift 2; for file; do if [ -f "$file" ]; then cp "$file" "$RELEASE/"; fi; done
    if [ -n "$ALTERED" ]; then echo altered > "$RELEASE/$ALTERED"; fi ;;
  "release download") mkdir -p "$7"; cp "$RELEASE/$5" "$7/" ;;
esac
`, { mode: 0o755 });
  const script = job('draft').match(/\n        run: \|\n([\s\S]*)$/)[1].replace(/^ {10}/gm, '');
  const log = path.join(root, 'gh.log');
  const env = { PATH: `${bin}:${process.env.PATH}`, GH_LOG: log, RELEASE: release, ALTERED: altered ?? '', VERSION: version, GH_REPO: 'o/r', GH_TOKEN: 'x', GITHUB_SHA: 'abc' };
  let failed = false;
  try { execFileSync('bash', ['-e', '-c', script], { cwd: work, env, stdio: 'pipe' }); } catch { failed = true; }
  return { failed, release, installers, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
}

test('the draft release holds the installers, SHA256SUMS covers them, and a missing or altered installer stops the release', { skip: !GNU_SHA256SUM }, (t) => {
  const ok = draftRun(t);
  assert.equal(ok.failed, false);
  assert.deepEqual(fs.readdirSync(ok.release).filter((name) => name !== 'notes.md').sort(), [...ok.installers, 'SHA256SUMS', 'oddessentials-agent-guild-1.20.0.tgz', 'yard-art-0123.tar.gz'].sort());
  assert.deepEqual(fs.readFileSync(path.join(ok.release, 'SHA256SUMS'), 'utf8').trim().split('\n').map((line) => line.split(/\s+/)[1]).sort(), [...ok.installers, 'oddessentials-agent-guild-1.20.0.tgz', 'yard-art-0123.tar.gz'].sort());
  execFileSync('sha256sum', ['--check', 'SHA256SUMS'], { cwd: ok.release, stdio: 'pipe' });

  for (const name of ok.installers) {
    const missing = draftRun(t, { missing: name });
    assert.equal(missing.failed, true, `${name} missing`);
    assert.equal(missing.calls, '', `nothing reaches the release without ${name}`);
    assert.equal(draftRun(t, { altered: name }).failed, true, `the release is checked for the ${name} it holds`);
  }
});

function publishRun(t, { publishes, after = 'absent' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-guild-publish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, 'work');
  const bin = path.join(root, 'bin');
  for (const dir of [work, bin, path.join(root, 'package')]) fs.mkdirSync(dir);
  const version = '1.20.0';
  fs.writeFileSync(path.join(root, 'package', 'package.json'), JSON.stringify({ name: '@o/p', version }));
  const tarball = `o-p-${version}.tgz`;
  execFileSync('tar', ['-czf', path.join(work, tarball), '-C', root, 'package']);
  execFileSync('/bin/sh', ['-c', 'sha256sum -- *.tgz > SHA256SUMS'], { cwd: work });
  const integrity = `sha512-${crypto.createHash('sha512').update(fs.readFileSync(path.join(work, tarball))).digest('base64')}`;
  const log = path.join(root, 'calls.log');
  fs.writeFileSync(path.join(bin, 'sleep'), `#!/bin/sh\necho "sleep $*" >> "$CALLS"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/bash
echo "$*" >> "$CALLS"
n=$(grep -c "^$1 " "$CALLS")
if [ "$1" = publish ]; then
  set -- $PUBLISHES
  case "\${!n}" in
    ok) echo "+ @o/p" ;;
    tlog) echo 'npm error code TLOG_CREATE_ENTRY_ERROR' >&2; echo 'npm error error creating tlog entry - (409)' >&2; exit 1 ;;
    e413) echo 'npm error code E413' >&2; exit 1 ;;
  esac
  exit 0
fi
absent() { echo 'npm error code E404' >&2; echo 'npm error 404 No match found for version 1.20.0' >&2; exit 1; }
[ "$n" = 1 ] && absent
case "$AFTER" in
  absent) absent ;;
  same) echo "$SAME" ;;
  other) echo sha512-other ;;
  empty) ;;
  no-package) echo 'npm error code E404' >&2; echo 'npm error 404 Not Found - GET https://registry.npmjs.org/@o%2fp - Not found' >&2; exit 1 ;;
  unreachable) echo 'npm error code ECONNRESET' >&2; exit 1 ;;
  server-error) echo 'npm error code E503' >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  const script = job('publish').match(/\n        run: \|\n([\s\S]*)$/)[1].replace(/^ {10}/gm, '');
  const output = path.join(root, 'output');
  const env = { PATH: `${bin}:${process.env.PATH}`, CALLS: log, PUBLISHES: publishes.join(' '), AFTER: after, SAME: integrity, VERSION: version, GITHUB_OUTPUT: output };
  const { status } = spawnSync('bash', ['-e', '-c', script], { cwd: work, env, stdio: 'pipe' });
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  return { status, integrity, tarball, output: fs.readFileSync(output, 'utf8'), publishes: calls.filter((line) => line.startsWith('publish ')), views: calls.filter((line) => line.startsWith('view ')), sleeps: calls.filter((line) => line.startsWith('sleep ')) };
}

test('a 409 from the Sigstore log publishes once more, with provenance, only after npm confirms the version is absent', { skip: !GNU_SHA256SUM }, (t) => {
  const retried = publishRun(t, { publishes: ['tlog', 'ok'] });
  assert.equal(retried.status, 0);
  assert.deepEqual(retried.publishes, Array(2).fill(`publish ./${retried.tarball} --provenance --access public`));
  assert.equal(retried.views.length, 2);
  assert.deepEqual(retried.sleeps, ['sleep 30']);
  assert.ok(retried.output.includes(`integrity=${retried.integrity}\n`), 'the job still reports what it published');

  const permanent = publishRun(t, { publishes: ['tlog', 'tlog', 'ok'] });
  assert.notEqual(permanent.status, 0, 'a second 409 stops the release');
  assert.equal(permanent.publishes.length, 2, 'there is one retry');
});

test('after a 409, a version npm already has is never published again, and only matching contents pass', { skip: !GNU_SHA256SUM }, (t) => {
  const same = publishRun(t, { publishes: ['tlog', 'ok'], after: 'same' });
  assert.equal(same.status, 0);
  assert.equal(same.publishes.length, 1);

  const other = publishRun(t, { publishes: ['tlog', 'ok'], after: 'other' });
  assert.notEqual(other.status, 0, 'different contents stop the release');
  assert.equal(other.publishes.length, 1);
});

test('after a 409, a registry answer that does not confirm absence stops the release without a retry', { skip: !GNU_SHA256SUM }, (t) => {
  for (const after of ['empty', 'no-package', 'unreachable', 'server-error']) {
    const run = publishRun(t, { publishes: ['tlog', 'ok'], after });
    assert.notEqual(run.status, 0, after);
    assert.equal(run.publishes.length, 1, after);
  }
});

test('only the Sigstore 409 is retried: any other publish error stops the release, and a clean publish runs once', { skip: !GNU_SHA256SUM }, (t) => {
  const unrelated = publishRun(t, { publishes: ['e413', 'ok'] });
  assert.notEqual(unrelated.status, 0);
  assert.equal(unrelated.publishes.length, 1);
  assert.equal(unrelated.views.length, 1, 'npm is not asked again');

  const clean = publishRun(t, { publishes: ['ok'] });
  assert.equal(clean.status, 0);
  assert.equal(clean.publishes.length, 1);
  assert.deepEqual(clean.sleeps, []);
});
