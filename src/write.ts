import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { link, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { signal } from './runtime.ts';

export function within(root: string, file: string) {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function inspect(file: string) {
  try {
    return await lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// Resolve the existing ancestor before creating anything. A dangling symlink
// must fail realpath, not be treated as a missing directory.
async function resolveParent(file: string, root?: string) {
  const dir = path.dirname(file);
  let ancestor = dir;
  while (!await inspect(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error(`找不到输出目录：${dir}`);
    ancestor = parent;
  }
  const base = await realpath(ancestor);
  if (root && !within(root, base)) throw new Error('保存路径必须在知识库内，请检查输出目录和符号链接。');
  return path.join(base, path.relative(ancestor, dir), path.basename(file));
}

export interface Destination {
  file: string;
  root?: string;
  resolved: string;
  stat?: BigIntStats;
}

export async function destination(file: string, root?: string): Promise<Destination> {
  signal.throwIfAborted();
  const resolved = await resolveParent(file, root);
  const stat = await inspect(resolved);
  if (stat && !stat.isFile()) throw new Error(`目标不是普通文件，请另选路径（不写入符号链接）：${file}`);
  return { file, root, resolved, stat };
}

async function checkUnchanged(dest: Destination) {
  const now = await destination(dest.file, dest.root);
  const a = dest.stat, b = now.stat;
  if (dest.resolved !== now.resolved || a?.dev !== b?.dev || a?.ino !== b?.ino ||
      a?.ctimeNs !== b?.ctimeNs || a?.mtimeNs !== b?.mtimeNs || a?.size !== b?.size) {
    throw new Error(`目标在预览期间已变化，已停止写入，请重新比较：${dest.file}`);
  }
}

export async function readOriginal(dest: Destination) {
  // The conflict menu can remain open while another process changes the file.
  await checkUnchanged(dest);
  const handle = await open(dest.resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (stat.dev !== dest.stat?.dev || stat.ino !== dest.stat.ino) throw new Error('文件已变化，请重新比较。');
    const bytes = await handle.readFile({ signal });
    await checkUnchanged(dest);
    if (!isUtf8(bytes) || bytes.includes(0)) throw new Error('目标不是 UTF-8 文本，请另存为新文件。');
    return bytes.toString('utf8');
  } finally {
    await handle.close();
  }
}

// Publish complete content only. link (unlike rename) cannot overwrite a
// concurrent creator, even if it arrived after the preview or last check.
async function publish(file: string, text: string, replacing?: Destination) {
  const tmp = path.join(path.dirname(file), `.corenym-${randomUUID()}.tmp`);
  const handle = await open(tmp, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      await handle.writeFile(text, { signal });
    } finally {
      await handle.close();
    }
    signal.throwIfAborted();
    if (replacing) {
      await checkUnchanged(replacing);
      signal.throwIfAborted();
      await rename(tmp, file);
      renamed = true;
    } else {
      await link(tmp, file);
    }
  } finally {
    if (!renamed) await unlink(tmp);
  }
}

export async function commit(dest: Destination, content: string, original?: { text: string; backup: string }) {
  await checkUnchanged(dest);
  const dir = path.dirname(dest.resolved);
  if (original) {
    await publish(path.join(dir, path.basename(original.backup)), original.text);
    await publish(dest.resolved, content, dest);
  } else {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await checkUnchanged(dest);
    await publish(dest.resolved, content);
  }
}
