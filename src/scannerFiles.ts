import { constants, lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import { Minimatch } from 'minimatch';
import { clean, signal } from './runtime.ts';
import { metadataParser } from './scannerDates.ts';
import type { Config, Note, Source } from './types.ts';

export const ignoredDirs = ['node_modules', 'plugins', 'attachments', 'attachment', 'assets', 'templates', 'template', '附件', '模板'];
const headerLimit = 64 * 1024;

// Includes are literal directory roots. A normally ignored directory requires
// an explicit include at or below it, not just an include of a broad ancestor.
function scope(c: Config) {
  const dirs = c.include.map(raw => {
    const dir = raw.replaceAll('\\', '/');
    if (!dir || win32.isAbsolute(dir) || /^[a-z]:/i.test(dir) || dir.split('/').includes('..')) {
      throw new Error('扫描目录必须是知识库内的相对目录。');
    }
    return posix.normalize(dir).replace(/\/$/, '').replace(/^\.$/, '');
  });
  const patterns = c.exclude.filter(Boolean).map(raw => new Minimatch(
    raw.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/|\/$/g, ''),
    { dot: true, matchBase: true, nonegate: true, nocomment: true, nocase: true },
  ));
  return (path: string, directory: boolean) => {
    if (!path || win32.isAbsolute(path) || /[\\\r\n\t]/.test(path) || clean(path) !== path) return false;
    const parts = path.split('/');
    const name = parts.at(-1)!;
    if (!directory && (name.startsWith('.') || !/\.(?:md|markdown)$/i.test(name) && !(c.txt && /\.txt$/i.test(name)))) return false;
    const parent = directory ? path : posix.dirname(path);
    let current = '', restricted = '';
    for (const part of parts) {
      if (!part || part === '.' || part === '..' || /^[a-z]:/i.test(part)) return false;
      current = current ? `${current}/${part}` : part;
      if (patterns.some(pattern => pattern.match(current))) return false;
      if (part.startsWith('.') || ignoredDirs.includes(part.toLowerCase())) restricted = current;
    }
    if (directory && patterns.some(pattern => pattern.match(`${path}/`))) return false;
    if (!dirs.length) return !restricted;
    // A single include must authorize the whole path. Combining a broad root
    // with a nested exception must not expose the exception's siblings.
    return dirs.some(dir => (!restricted || dir === restricted || dir.startsWith(`${restricted}/`)) &&
      (!dir || dir === parent || parent.startsWith(`${dir}/`) || (directory && dir.startsWith(`${path}/`))));
  };
}

// Both passes verify the path and the opened inode. O_NOFOLLOW alone does
// not protect against replacing a parent directory with a link.
async function readNote(vault: string, path: string, expected?: Note) {
  signal.throwIfAborted();
  const file = join(vault, path);
  if (await realpath(file) !== file) throw new Error('符号链接');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat();
    const { size, mtimeMs, ctimeMs, dev, ino } = before;
    const check = async () => {
      const info = await lstat(file);
      if (!info.isFile() || info.dev !== dev || info.ino !== ino || info.size !== size ||
          info.mtimeMs !== mtimeMs || info.ctimeMs !== ctimeMs || await realpath(file) !== file) {
        throw new Error('来源变化');
      }
    };
    if (!before.isFile() || (expected && (expected.size !== size || expected.mtimeMs !== mtimeMs ||
        ('ctimeMs' in expected && expected.ctimeMs !== ctimeMs)))) throw new Error('来源变化');
    await check();
    let data: Buffer;
    if (expected) {
      data = await handle.readFile({ signal });
    } else {
      data = Buffer.allocUnsafe(Math.min(size, headerLimit));
      let offset = 0;
      while (offset < data.length) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) throw new Error('来源变化');
        offset += bytesRead;
      }
    }
    await check();
    if (data.includes(0)) throw new Error('非文本文件');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data, { stream: data.length < size });
    const note = { path, size, mtimeMs, ctimeMs, date: null, dateSource: 'none' };
    return { note, text };
  } finally { await handle.close(); }
}

export async function discover(vault: string, c: Config, warnings: string[]) {
  const notes: Note[] = [];
  const eligible = scope(c);
  const parse = metadataParser(c, warnings);
  let links = 0, generated = 0, templates = 0, linked = 0;
  async function visit(dir: string) {
    signal.throwIfAborted();
    const absolute = join(vault, dir);
    let entries;
    try {
      if (await realpath(absolute) !== absolute) throw new Error('目录变化');
      entries = await readdir(absolute, { withFileTypes: true });
    } catch {
      if (!dir) throw new Error('无法列出知识库目录，请检查权限后重试。');
      warnings.push(`${dir}：目录不可访问，请检查权限或符号链接。`);
      return;
    }
    for (const entry of entries) {
      signal.throwIfAborted();
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { links++; continue; }
      if (entry.isDirectory()) {
        if (/^(?:templates?|模板)$/i.test(entry.name)) templates++;
        if (eligible(path, true)) await visit(path);
      } else if (entry.isFile() && eligible(path, false)) {
        try {
          const { note, text } = await readNote(vault, path);
          if (!parse(note, text)) { generated++; continue; }
          if (/\[\[|\]\(/.test(text)) linked++;
          notes.push(note);
        } catch {
          signal.throwIfAborted();
          warnings.push(`${path}：已跳过，请检查权限、文件变化、UTF-8 编码或文件头格式。`);
        }
      }
    }
  }
  await visit('');
  notes.sort((a, b) => {
    if (a.date === b.date) return a.path.localeCompare(b.path);
    if (!a.date) return 1;
    if (!b.date) return -1;
    return a.date < b.date ? -1 : 1;
  });
  return { notes, links, generated, templates, linked };
}

export async function selected(vault: string, c: Config, notes: Note[]): Promise<Source[]> {
  const result: Source[] = [];
  const eligible = scope(c);
  const parse = metadataParser(c, []);
  for (const item of notes) {
    if (!eligible(item.path, false)) throw new Error('来源路径越界或不在允许范围内，请重新扫描。');
    try {
      const { note, text } = await readNote(vault, item.path, item);
      if (!parse(note, text.slice(0, headerLimit))) throw new Error('生成文件');
      result.push({ ...item, text });
    } catch {
      signal.throwIfAborted();
      throw new Error(`${item.path}：来源已变化、不可访问或存在符号链接，请重新扫描。`);
    }
  }
  return result;
}
