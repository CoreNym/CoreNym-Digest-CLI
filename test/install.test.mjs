import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';

const project = fileURLToPath(new URL('../', import.meta.url));
const release = join(project, 'release');
const aliases = ['corenym-digest', 'comd'];
const supported = ['darwin', 'linux'].includes(process.platform) && ['x64', 'arm64'].includes(process.arch);

function resultMessage(result) {
  return `${result.stdout}${result.stderr}\nexit=${result.status}, signal=${result.signal}`;
}

function successful(result) {
  assert.equal(result.status, 0, resultMessage(result));
  assert.equal(result.signal, null, resultMessage(result));
  return result.stdout;
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Exercise the release built by release:package. Rebuilding the application or
// downloading a runtime inside these tests would hide release packaging defects.
test('release installer preserves a working installation through reinstall, upgrade, and checksum failure', {
  skip: supported ? false : 'Release archives support darwin/linux on x64/arm64.',
  timeout: 180_000,
}, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'corenym installer '));
  const children = new Set();
  const server = createServer();
  let heldDownload;
  t.after(async () => {
    heldDownload?.resume.resolve();
    await Promise.all([...children].map(child => new Promise(resolveExit => {
      child.once('close', resolveExit);
      child.kill('SIGKILL');
    })));
    server.closeAllConnections();
    if (server.listening) await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
    await rm(scratch, { recursive: true, force: true });
  });

  const home = join(scratch, 'home with spaces');
  const cwd = join(scratch, 'working directory with spaces');
  const bin = join(home, '.local', 'bin');
  const root = join(home, '.local', 'share', 'corenym-digest');
  const current = join(root, 'current');
  const configHome = join(home, '.config');
  const config = join(configHome, 'corenym-digest', 'config.json');
  await Promise.all([mkdir(bin, { recursive: true }), mkdir(cwd)]);
  const unrelatedCommand = join(bin, 'unrelated-command');
  const unrelatedData = join(home, '.local', 'share', 'unrelated-app', 'keep');
  await mkdir(resolve(unrelatedData, '..'), { recursive: true });
  await writeFile(unrelatedCommand, 'unrelated command\n', { mode: 0o755 });
  await writeFile(unrelatedData, 'unrelated application data\n');

  const env = {
    ...process.env,
    HOME: home,
    ZDOTDIR: home,
    XDG_CONFIG_HOME: configHome,
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    NO_COLOR: '1',
  };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;

  function run(command, args, options = {}) {
    return new Promise((resolveRun, reject) => {
      const child = spawn(command, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
        ...options,
      });
      children.add(child);
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (status, signal) => {
        children.delete(child);
        resolveRun({ status, signal, stdout, stderr });
      });
    });
  }

  let version;
  try {
    version = (await readFile(join(release, 'version.txt'), 'utf8')).trim();
  } catch (error) {
    assert.fail(`Build the native release with npm run release:package before running installer integration tests. ${error.message}`);
  }
  assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  const archiveName = value => `corenym-digest-v${value}-${process.platform}-${process.arch}.tar.gz`;
  const originalName = archiveName(version);
  const originalArchive = join(release, originalName);
  const originalChecksum = join(release, `${originalName}.sha256`);
  await Promise.all([access(originalArchive), access(originalChecksum)]);
  const assets = new Map([
    [originalName, originalArchive],
    [`${originalName}.sha256`, originalChecksum],
  ]);
  const requests = [];
  let publishedVersion = version;
  server.on('request', (request, response) => {
    const serve = async () => {
      const name = request.url?.slice(1);
      requests.push(name);
      if (name === 'version.txt') {
        response.end(`${publishedVersion}\n`);
        return;
      }
      const asset = assets.get(name);
      if (!asset) {
        response.writeHead(404).end('Unknown release asset');
        return;
      }
      if (heldDownload?.name === name) {
        heldDownload.arrived.resolve();
        await heldDownload.resume.promise;
      }
      if (Buffer.isBuffer(asset)) response.end(asset);
      else await pipeline(createReadStream(asset), response);
    };
    serve().catch(error => response.destroy(error));
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  env.CORENYM_RELEASE_URL = `http://127.0.0.1:${server.address().port}`;
  const install = () => run('/bin/sh', [join(project, 'install.sh')]);
  const cli = (name, ...args) => run(name, args, { env: { ...env, PATH: `${bin}${delimiter}${process.env.PATH || ''}` } });

  async function assertCommands(expectedVersion) {
    for (const name of aliases) {
      const link = join(bin, name);
      assert.ok((await lstat(link)).isSymbolicLink(), `${name} must be a symlink`);
      assert.equal(await readlink(link), join(current, 'bin', name));
      await access(link, constants.X_OK);
      assert.equal(successful(await cli(name, '--version')).trim(), expectedVersion);
      const help = successful(await cli(name, '--help'));
      assert.match(help, /Usage: corenym-digest/);
      assert.match(help, /--version/);
      assert.match(help, /--help/);
    }
  }

  async function assertNoStaging() {
    const entries = await readdir(root);
    assert.ok(!entries.some(name => name.startsWith('.install')), `Installer staging remains: ${entries.join(', ')}`);
  }

  function corruptChecksum(name) {
    assets.set(`${name}.sha256`, Buffer.from(`${'0'.repeat(64)}  ${name}\n`));
  }

  await t.test('checksum verification rejects a fresh installation before extraction or command creation', async () => {
    corruptChecksum(originalName);
    const failed = await install();
    assert.notEqual(failed.status, 0, resultMessage(failed));
    assert.match(failed.stderr, /SHA256 verification failed/);
    await assert.rejects(lstat(current), { code: 'ENOENT' });
    for (const name of aliases) await assert.rejects(lstat(join(bin, name)), { code: 'ENOENT' });
    assert.deepEqual(await readdir(root), []);
    assets.set(`${originalName}.sha256`, originalChecksum);
  });

  let originalTarget;
  let originalEntries;
  await t.test('installs the exact release assets and runs both aliases from paths with spaces', async () => {
    requests.length = 0;
    successful(await install());
    assert.deepEqual(requests, ['version.txt', originalName, `${originalName}.sha256`]);
    assert.ok((await lstat(current)).isSymbolicLink());
    originalTarget = await readlink(current);
    assert.equal((await readFile(join(current, '.archive-sha256'), 'utf8')).trim(), await sha256(originalArchive));
    await assertCommands(version);
    const noSystemNode = await run('/bin/sh', ['-c', '. "$HOME/.local/share/corenym-digest/env"; corenym-digest --version; comd --version'], {
      env: { ...env, PATH: `${bin}:/usr/sbin:/sbin:/usr/bin:/bin` },
    });
    assert.deepEqual(successful(noSystemNode).trim().split(/\r?\n/), [version, version]);
    await assertNoStaging();
    originalEntries = (await readdir(root)).sort();
  });

  const settings = '{"theme":"mono","timezone":"UTC","weekStart":7}\n';
  await mkdir(resolve(config, '..'), { recursive: true });
  await writeFile(config, settings);
  const initFiles = ['.profile', '.bashrc', '.bash_profile', '.zshrc', '.zprofile'];
  const initialHooks = await Promise.all(initFiles.map(name => readFile(join(home, name), 'utf8')));

  await t.test('reinstall reuses the active payload and preserves configuration and shell hooks', async () => {
    successful(await install());
    assert.equal(await readlink(current), originalTarget);
    assert.deepEqual((await readdir(root)).sort(), originalEntries);
    assert.equal(await readFile(config, 'utf8'), settings);
    assert.deepEqual(await Promise.all(initFiles.map(name => readFile(join(home, name), 'utf8'))), initialHooks);
    await assertCommands(version);
    await assertNoStaging();
  });

  // Derive a second real release from the built payload. Only package metadata
  // changes, so the same bundled runtime and application exercise upgrade paths.
  const unpacked = join(scratch, 'upgrade payload');
  await mkdir(unpacked);
  successful(await run('tar', ['-xzf', originalArchive, '-C', unpacked]));
  const metadataFile = join(unpacked, 'corenym-digest', 'app', 'package.json');
  const metadata = JSON.parse(await readFile(metadataFile, 'utf8'));
  const [major, minor, patch] = version.split('-')[0].split('.').map(Number);
  const upgradedVersion = `${major}.${minor}.${patch + 1}`;
  metadata.version = upgradedVersion;
  await writeFile(metadataFile, `${JSON.stringify(metadata, null, 2)}\n`);
  const upgradedName = archiveName(upgradedVersion);
  const upgradedArchive = join(scratch, upgradedName);
  // Use fast compression since this fixture is local and never published.
  const tar = spawn('tar', ['-cf', '-', '-C', unpacked, 'corenym-digest'], {
    env: { ...env, COPYFILE_DISABLE: '1' }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000,
  });
  children.add(tar);
  function archiveProcess(child) {
    return new Promise((resolveArchive, reject) => {
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (status, signal) => {
        children.delete(child);
        if (status === 0 && signal === null) resolveArchive();
        else reject(new Error(`Archive fixture failed (${status}, ${signal}): ${stderr}`));
      });
    });
  }
  await Promise.all([
    archiveProcess(tar),
    pipeline(tar.stdout, createGzip({ level: 1 }), createWriteStream(upgradedArchive)),
  ]);
  const upgradedChecksum = Buffer.from(`${await sha256(upgradedArchive)}  ${upgradedName}\n`);
  assets.set(upgradedName, upgradedArchive);
  assets.set(`${upgradedName}.sha256`, upgradedChecksum);

  let upgradedTarget;
  await t.test('upgrade keeps the previous release usable while downloading and switches current without altering settings', async () => {
    publishedVersion = upgradedVersion;
    heldDownload = { name: upgradedName, arrived: Promise.withResolvers(), resume: Promise.withResolvers() };
    const upgrading = install();
    try {
      await Promise.race([
        heldDownload.arrived.promise,
        upgrading.then(result => { throw new Error(`Installer exited before the upgrade download: ${resultMessage(result)}`); }),
      ]);
      assert.ok((await lstat(current)).isSymbolicLink());
      assert.equal(await readlink(current), originalTarget);
      await assertCommands(version);
      assert.equal(await readFile(config, 'utf8'), settings);
    } finally {
      heldDownload.resume.resolve();
    }
    successful(await upgrading);
    heldDownload = undefined;
    upgradedTarget = await readlink(current);
    assert.notEqual(upgradedTarget, originalTarget);
    assert.ok((await lstat(current)).isSymbolicLink());
    assert.equal(JSON.parse(await readFile(join(originalTarget, 'app', 'package.json'), 'utf8')).version, version);
    assert.equal(successful(await run(join(originalTarget, 'bin', 'corenym-digest'), ['--version'])).trim(), version);
    await assertCommands(upgradedVersion);
    assert.equal(await readFile(config, 'utf8'), settings);
    const shown = JSON.parse(successful(await cli('comd', 'config', 'show', '--json')));
    assert.equal(shown.theme, 'mono');
    assert.equal(shown.timezone, 'UTC');
    assert.equal(shown.weekStart, 7);
    assert.deepEqual(await Promise.all(initFiles.map(name => readFile(join(home, name), 'utf8'))), initialHooks);
    await assertNoStaging();
  });

  await t.test('a tampered checksum leaves the active upgraded release and all user data untouched', async () => {
    const before = (await readdir(root)).sort();
    corruptChecksum(upgradedName);
    const failed = await install();
    assert.notEqual(failed.status, 0, resultMessage(failed));
    assert.match(failed.stderr, /SHA256 verification failed/);
    assert.equal(await readlink(current), upgradedTarget);
    assert.deepEqual((await readdir(root)).sort(), before);
    await assertCommands(upgradedVersion);
    assert.equal(await readFile(config, 'utf8'), settings);
    assert.equal(await readFile(unrelatedCommand, 'utf8'), 'unrelated command\n');
    assert.equal(await readFile(unrelatedData, 'utf8'), 'unrelated application data\n');
    await assertNoStaging();
  });
});
