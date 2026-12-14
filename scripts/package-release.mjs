#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  access, chmod, copyFile, cp, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm,
  stat, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NODE_VERSION = '24.24.0';
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cancellation = new AbortController();
let interruptedSignal;

function interrupt(signal) {
  interruptedSignal = signal;
  cancellation.abort();
}

function run(command, args, options = {}) {
  cancellation.signal.throwIfAborted();
  const { capture = false, ...spawnOptions } = options;
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
      ...spawnOptions,
      signal: cancellation.signal,
    });
    let stdout = '';
    if (capture) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => { stdout += chunk; });
    }
    let spawnError;
    child.once('error', error => { spawnError = error; });
    child.once('close', (code, signal) => {
      if (spawnError) reject(spawnError);
      else if (code === 0) resolveRun(stdout);
      else reject(new Error(`${basename(command)} failed (${signal ?? `exit ${code}`})`));
    });
  });
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) {
    cancellation.signal.throwIfAborted();
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function download(url, destination) {
  await run('curl', [
    '--fail', '--silent', '--show-error', '--location',
    '--proto', '=https', '--proto-redir', '=https', '--tlsv1.2',
    '--output', destination, url,
  ]);
}

function outputDirectory(args) {
  if (args.length === 0) return join(projectRoot, 'release');
  if (args.length === 2 && args[0] === '--output' && args[1]) {
    return resolve(args[1]);
  }
  throw new Error('Usage: node scripts/package-release.mjs [--output <dir>]');
}

async function bundleLinuxLibraries(runtime, systemExecutables) {
  const libraryDirectory = join(runtime, 'lib');
  const notices = join(runtime, 'licenses');
  await mkdir(libraryDirectory, { recursive: true });
  await mkdir(notices, { recursive: true });
  const paths = new Set(systemExecutables);
  let loader;
  for (const executable of systemExecutables) {
    const output = await run('ldd', [executable], { capture: true });
    for (const line of output.split('\n')) {
      if (/=>\s+not found/.test(line)) {
        throw new Error(`A build-host library is missing for ${executable}: ${line.trim()}`);
      }
      const match = /^\s*(?:\S+\s+=>\s+)?(\/\S+)\s+\(/.exec(line);
      if (!match) continue;
      paths.add(match[1]);
      if (/^ld-linux.*\.so(?:\.\d+)*$/.test(basename(match[1]))) {
        loader = match[1];
      }
    }
  }
  if (!loader) throw new Error('Unable to locate the Linux dynamic loader.');

  const installedLibraries = new Map();
  const copyrightPackages = new Set();
  for (const path of paths) {
    const resolved = await realpath(path);
    if (!systemExecutables.includes(path)) {
      const name = basename(path);
      const previous = installedLibraries.get(name);
      if (previous && previous !== resolved) {
        throw new Error(`Conflicting Linux library paths for ${name}`);
      }
      if (!previous) await copyFile(resolved, join(libraryDirectory, name));
      installedLibraries.set(name, resolved);
    }
    // The build host provisions clipboard helpers through apt. Retain the
    // copyright and license notices for each bundled system component.
    // Query the basename under either /usr or the root because Debian's
    // merged /usr can register a different spelling of a library path.
    const ownership = await run('dpkg-query', ['--search', `*/${basename(resolved)}`], { capture: true });
    for (const line of ownership.trim().split('\n')) {
      const separator = line.indexOf(': /');
      if (separator < 0) throw new Error(`Unable to determine the license owner of ${path}`);
      for (const packageName of line.slice(0, separator).split(', ')) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9.+:-]*$/.test(packageName)) continue;
        const unqualifiedName = packageName.replace(/:[^:]+$/, '');
        if (copyrightPackages.has(unqualifiedName)) continue;
        copyrightPackages.add(unqualifiedName);
        await copyFile(join('/usr/share/doc', unqualifiedName, 'copyright'), join(notices, `${unqualifiedName}.copyright`));
      }
    }
  }
  // Debian copyright files can refer to these shared license texts.
  await cp('/usr/share/common-licenses', join(notices, 'common-licenses'), { recursive: true, dereference: true });
  await writeFile(join(notices, 'system-packages.txt'), await run('dpkg-query', [
    '--show', '--showformat=${binary:Package} ${Version} ${source:Package} ${source:Version}\\n',
    ...copyrightPackages,
  ], { capture: true }));
  await copyFile(await realpath(loader), join(runtime, 'bin', 'ld.so'));
  await chmod(join(runtime, 'bin', 'ld.so'), 0o755);
}

async function findHostExecutable(name) {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = resolve(directory || '.', name);
    try {
      await access(candidate, 1);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
    }
  }
  throw new Error(`Linux packaging requires ${name} on PATH. Install xsel and wl-clipboard through apt on the build host.`);
}

async function requireHostElf(path) {
  const executable = await open(path, 'r');
  const header = Buffer.alloc(20);
  try {
    await executable.read(header, 0, header.length, 0);
  } finally {
    await executable.close();
  }
  const machine = process.arch === 'arm64' ? 183 : 62;
  if (header.toString('hex', 0, 4) !== '7f454c46' || header[4] !== 2
    || header[5] !== 1 || header.readUInt16LE(18) !== machine) {
    throw new Error(`${path} must be a Linux ${process.arch} ELF executable.`);
  }
}

async function preparePlatformDependencies(app, runtime) {
  // NAPI-RS publishes complete native packages. No install script is required,
  // but npm can otherwise silently skip an optional package on download failure.
  const platformSuffix = process.platform === 'linux'
    ? `linux-${process.arch}-gnu`
    : `darwin-${process.arch}`;
  const bindingDirectory = join(app, 'node_modules', '@napi-rs', `keyring-${platformSuffix}`);
  const binding = JSON.parse(await readFile(join(bindingDirectory, 'package.json'), 'utf8'));
  const bindingPath = join(bindingDirectory, binding.main);
  if (!(await stat(bindingPath)).isFile()) {
    throw new Error(`Missing native keyring artifact for ${platformSuffix}`);
  }

  // The published fallback is x64-only and requires X11 shared libraries.
  // Bundle the X11 and Wayland helpers with their own private loader/libraries.
  const fallback = join(app, 'node_modules', 'clipboardy', 'fallbacks', 'linux', 'xsel');
  if (process.platform === 'linux') {
    await mkdir(join(runtime, 'libexec'), { recursive: true });
    const helpers = ['xsel', 'wl-copy', 'wl-paste'];
    const hostExecutables = [];
    for (const name of helpers) {
      const hostExecutable = await findHostExecutable(name);
      await requireHostElf(hostExecutable);
      hostExecutables.push(hostExecutable);
      await copyFile(hostExecutable, join(runtime, 'libexec', name));
      await chmod(join(runtime, 'libexec', name), 0o755);
      await writeFile(join(runtime, 'bin', name), `#!/bin/sh\nset -eu\nroot=$(CDPATH= cd -P "$(dirname "$0")/../.." && pwd)\nexec "$root/runtime/bin/ld.so" --library-path "$root/runtime/lib" "$root/runtime/libexec/${name}" "$@"\n`, { mode: 0o755 });
    }
    await bundleLinuxLibraries(runtime, hostExecutables);
    await writeFile(fallback, `#!/bin/sh\nset -eu\nroot=$(CDPATH= cd -P "$(dirname "$0")/../../../../.." && pwd)\nexec "$root/runtime/bin/xsel" "$@"\n`);
  }
  await chmod(fallback, 0o755);
}

async function build(output, staging) {
  const { platform, arch } = process;
  if (!['darwin', 'linux'].includes(platform) || !['arm64', 'x64'].includes(arch)) {
    throw new Error(`Unsupported build host ${platform}-${arch}. Use macOS or Linux on arm64 or x64.`);
  }
  if (platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime) {
    throw new Error('The official Linux Node runtime requires a glibc build host.');
  }

  const packageJson = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8'));
  const version = packageJson.version;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?(?:\+[\da-zA-Z.-]+)?$/.test(version)) {
    throw new Error('package.json must contain a valid release version.');
  }
  const archiveName = `corenym-digest-v${version}-${platform}-${arch}.tar.gz`;
  const nodeDirectoryName = `node-v${NODE_VERSION}-${platform}-${arch}`;
  const nodeArchiveName = `${nodeDirectoryName}.tar.gz`;
  const nodeReleaseUrl = `https://nodejs.org/dist/v${NODE_VERSION}`;
  const nodeArchive = join(staging, nodeArchiveName);
  const sums = join(staging, 'SHASUMS256.txt');

  console.log(`Downloading and verifying Node v${NODE_VERSION} for ${platform}-${arch}`);
  await download(`${nodeReleaseUrl}/SHASUMS256.txt`, sums);
  await download(`${nodeReleaseUrl}/${nodeArchiveName}`, nodeArchive);
  const sumLines = (await readFile(sums, 'utf8')).split(/\r?\n/);
  const expectedHashes = sumLines.flatMap(line => {
    const match = /^([a-fA-F0-9]{64})\s+\*?(\S+)$/.exec(line);
    return match?.[2] === nodeArchiveName ? [match[1].toLowerCase()] : [];
  });
  if (expectedHashes.length !== 1 || await sha256(nodeArchive) !== expectedHashes[0]) {
    throw new Error(`Official Node SHA256 verification failed for ${nodeArchiveName}`);
  }
  await run('tar', ['-xzf', nodeArchive, '-C', staging]);
  const nodeDistribution = join(staging, nodeDirectoryName);

  const root = join(staging, 'corenym-digest');
  const app = join(root, 'app');
  const runtime = join(root, 'runtime');
  const bin = join(root, 'bin');
  await Promise.all([
    mkdir(app, { recursive: true }),
    mkdir(join(runtime, 'bin'), { recursive: true }),
    mkdir(bin, { recursive: true }),
  ]);
  await Promise.all(['package.json', 'package-lock.json', 'LICENSE'].map(name =>
    copyFile(join(projectRoot, name), join(app, name))));
  await cp(join(projectRoot, 'knowledge-base-template'), join(app, 'knowledge-base-template'), { recursive: true });

  console.log('Building the application with the local TypeScript compiler');
  await run(process.execPath, [
    join(projectRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
    '--project', join(projectRoot, 'tsconfig.json'),
    '--outDir', join(app, 'dist'),
  ]);

  console.log('Installing locked production dependencies with lifecycle scripts disabled');
  await run(join(nodeDistribution, 'bin', 'node'), [
    join(nodeDistribution, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    'ci', '--omit=dev', '--include=optional', '--ignore-scripts', '--no-audit', '--no-fund',
  ], {
    cwd: app,
    env: {
      ...process.env,
      PATH: `${join(nodeDistribution, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
    },
  });
  await rm(join(app, 'node_modules', '.bin'), { recursive: true, force: true });
  await preparePlatformDependencies(app, runtime);
  // Loading does not contact a keychain or clipboard session. It catches a
  // missing native package or library before producing a release archive.
  await run(join(nodeDistribution, 'bin', 'node'), [
    '--input-type=module', '--eval',
    "await import('@napi-rs/keyring'); await import('clipboardy');",
  ], { cwd: app });

  await copyFile(join(nodeDistribution, 'bin', 'node'), join(runtime, 'bin', 'node'));
  await chmod(join(runtime, 'bin', 'node'), 0o755);
  // Node's LICENSE includes the notices for the third-party code in the binary.
  // Retain any additional official top-level notice files as well.
  for (const entry of await readdir(nodeDistribution, { withFileTypes: true })) {
    if (entry.isFile() && /^(?:LICENSE|NOTICE|COPYING|COPYRIGHT|AUTHORS)(?:[.-].*)?$/i.test(entry.name)) {
      await copyFile(join(nodeDistribution, entry.name), join(runtime, entry.name));
    }
  }
  await access(join(runtime, 'LICENSE'));
  await copyFile(join(projectRoot, 'scripts', 'launch.sh'), join(bin, 'corenym-digest'));
  await chmod(join(bin, 'corenym-digest'), 0o755);
  await Promise.all(['comd', 'cndigest'].map(name => copyFile(join(bin, 'corenym-digest'), join(bin, name))));

  console.log(`Creating ${archiveName}`);
  const archive = join(staging, archiveName);
  await run('tar', ['-czf', archive, '-C', staging, 'corenym-digest'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  await writeFile(`${archive}.sha256`, `${await sha256(archive)}  ${archiveName}\n`);
  await writeFile(join(staging, 'version.txt'), `${version}\n`);
  cancellation.signal.throwIfAborted();
  await mkdir(output, { recursive: true });
  const outputStaging = await mkdtemp(join(output, '.corenym-digest-'));
  try {
    for (const name of [archiveName, `${archiveName}.sha256`, 'version.txt']) {
      await copyFile(join(staging, name), join(outputStaging, name));
      cancellation.signal.throwIfAborted();
      await rename(join(outputStaging, name), join(output, name));
    }
  } finally {
    await rm(outputStaging, { recursive: true, force: true });
  }
  console.log(`Release artifacts written to ${output}`);
}

async function main() {
  const output = outputDirectory(process.argv.slice(2));
  const staging = await mkdtemp(join(tmpdir(), 'corenym-digest-release-'));
  const onInterrupt = () => interrupt('SIGINT');
  const onTerminate = () => interrupt('SIGTERM');
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  try {
    await build(output, staging);
  } finally {
    await rm(staging, { recursive: true, force: true });
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onTerminate);
  }
}

try {
  await main();
} catch (error) {
  console.error(`Release packaging failed: ${interruptedSignal ?? error.message}`);
  process.exitCode = interruptedSignal === 'SIGINT' ? 130 : interruptedSignal === 'SIGTERM' ? 143 : 1;
}
