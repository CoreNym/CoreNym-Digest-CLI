import { createHash } from 'node:crypto';
import { access, constants, lstat, readdir, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { cacheDir, expand, writeJson } from './config.ts';
import { clean, signal } from './runtime.ts';
import { discover, ignoredDirs, selected } from './scannerFiles.ts';
import type { Config, Note, Source } from './types.ts';

export interface Report {
  vault: string;
  notes: Note[];
  warnings: string[];
  changes: { added: number; removed: number; changed: number };
  files: number;
  dated: number;
  undated: number;
  coverage: number;
  dateRange: { start: string | null; end: string | null };
  included: string[];
  excluded: string[];
  layouts: Record<string, number>;
  dateSources: Record<string, number>;
  markdown: number;
  txt: number;
  templates: number;
  linked: number;
  indexes: number;
  generated: number;
  links: number;
}

export async function root(path: string): Promise<string> {
  if (!path.trim()) throw new Error('请先选择知识库目录。');
  try {
    const canonical = await realpath(expand(path));
    if (!(await stat(canonical)).isDirectory()) throw new Error();
    await access(canonical, constants.R_OK | constants.X_OK);
    return canonical;
  } catch {
    throw new Error(`无法访问知识库目录 ${clean(path)}，请检查路径和读取权限。`);
  }
}

export async function suggestVault(): Promise<string> {
  const cwd = process.cwd();
  let archive: string | undefined, fallback: string | undefined;
  for (let dir = cwd; ; dir = dirname(dir)) {
    signal.throwIfAborted();
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      // Prefer a recognizable root over a nested directory full of dated notes.
      if (entries.some(e => e.isDirectory() && /^(?:\.obsidian|journal|diary|notes|knowledge|日记|笔记)$/i.test(e.name))) {
        return await root(dir);
      }
      if (!archive && entries.some(e => e.isDirectory() && /^\d{4}$/.test(e.name))) archive = dir;
      if (!fallback && entries.some(e => e.isFile() && !e.name.startsWith('.') && /\.(?:md|markdown|txt)$/i.test(e.name))) {
        fallback = dir;
      }
    } catch { /* An inaccessible ancestor need not prevent a local suggestion. */ }
    if (dirname(dir) === dir) return archive ?? fallback ?? cwd;
  }
}

const indexSchema = z.object({
  version: z.literal(1),
  notes: z.array(z.object({
    path: z.string(), date: z.string().nullable(), dateSource: z.string(),
    size: z.number(), mtimeMs: z.number(), ctimeMs: z.number(),
  })),
});

async function indexFile(vault: string) {
  // Resolve existing ancestors even for the first write: XDG_CACHE_HOME may
  // point inside the vault, including through a symlink.
  let parent = resolve(cacheDir);
  const missing: string[] = [];
  while (true) {
    try {
      const target = resolve(await realpath(parent), ...missing);
      const rel = relative(vault, target);
      if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) {
        throw new Error('缓存目录位于知识库内，请将 XDG_CACHE_HOME 移至库外。');
      }
      const id = createHash('sha256').update(vault).digest('hex');
      return join(target, `index-${id}.json`);
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT') || dirname(parent) === parent) throw e;
      missing.unshift(basename(parent));
      parent = dirname(parent);
    }
  }
}

export async function clearIndex(c: Config): Promise<void> {
  const file = await indexFile(await root(c.vault));
  try { await unlink(file); } catch (e) {
    if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e;
  }
}

export async function scan(c: Config, index = false): Promise<Report> {
  const vault = await root(c.vault);
  const warnings: string[] = [];
  const { notes, links, generated, templates, linked } = await discover(vault, c, warnings);
  signal.throwIfAborted();
  let previous: z.infer<typeof indexSchema>['notes'] = [];
  let file: string | undefined;
  try {
    file = await indexFile(vault);
    if (!(await lstat(file)).isFile()) throw new Error('索引不是文件');
    previous = indexSchema.parse(JSON.parse(await readFile(file, { encoding: 'utf8', signal }))).notes;
  } catch (e) {
    signal.throwIfAborted();
    if (!file && index) throw e;
    if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) {
      warnings.push('无法读取索引，按首次扫描统计。请检查缓存目录或清除并重建索引。');
    }
  }
  const old = new Map(previous.map(n => [n.path, n]));
  const changes = { added: 0, removed: 0, changed: 0 };
  const layouts: Record<string, number> = {};
  const dateSources: Record<string, number> = {};
  let dated = 0, txt = 0, indexes = 0;
  for (const note of notes) {
    const before = old.get(note.path);
    if (!before) changes.added++;
    else {
      if (before.size !== note.size || before.mtimeMs !== note.mtimeMs ||
          ('ctimeMs' in note && before.ctimeMs !== note.ctimeMs) ||
          before.date !== note.date || before.dateSource !== note.dateSource) changes.changed++;
      old.delete(note.path);
    }
    if (note.date) dated++;
    if (/\.txt$/i.test(note.path)) txt++;
    if (/^(?:readme|index|目录|索引)\./i.test(basename(note.path))) indexes++;
    const layout = /(?:^|\/)\d{4}\/(?:0?[1-9]|1[0-2])(?:月|[ ._-][^/]*)?\//.test(note.path) ? '年份/月份目录'
      : /(?:^|\/)\d{4}\//.test(note.path) ? '年份目录'
      : /(?:^|\/)(?:journal|diary|daily|日记|日志)\//i.test(note.path) ? '日志目录'
      : note.path.includes('/') ? '主题或其他目录' : '根目录';
    layouts[layout] = (layouts[layout] ?? 0) + 1;
    dateSources[note.dateSource] = (dateSources[note.dateSource] ?? 0) + 1;
  }
  changes.removed = old.size;
  const files = notes.length;
  signal.throwIfAborted();
  if (index && file) await writeJson(file, { version: 1, notes });
  return {
    vault, notes, warnings, changes, files, dated, undated: files - dated,
    coverage: files ? Math.round(1000 * dated / files) / 10 : 0,
    dateRange: { start: notes[0]?.date ?? null, end: notes[dated - 1]?.date ?? null },
    included: c.include, excluded: c.exclude, layouts, dateSources,
    markdown: files - txt, txt, templates, linked, indexes, links, generated,
  };
}

export async function loadSources(c: Config, notes: Note[]): Promise<Source[]> {
  return selected(await root(c.vault), c, notes);
}

export function formatReport(r: Report): string {
  const counts = (items: Record<string, number>) => Object.entries(items).map(([key, count]) => `${key} ${count}`).join('、') || '无';
  const sources = counts(r.dateSources).replaceAll('frontmatter:', '字段 ').replace('filename ', '文件名 ')
    .replace('content ', '正文 ').replace('mtime ', '修改时间 ').replace('none ', '无日期 ');
  const lines = [
    `扫描报告：${r.vault}`,
    `布局依据：${counts(r.layouts)}；模板目录 ${r.templates}，索引/README ${r.indexes}，含链接 ${r.linked}`,
    `共 ${r.files} 份（Markdown ${r.markdown}，TXT ${r.txt}），日期已识别 ${r.dated}，未分类 ${r.undated}，覆盖率 ${r.coverage}%`,
    `日期来源：${sources}；时间范围：${r.dateRange.start ?? '无'} 至 ${r.dateRange.end ?? '无'}`,
    `范围：${r.included.join('、') || '全部允许目录'}；排除规则：${r.excluded.join('、') || '无'}`,
    `默认排除：隐藏目录和文件、${ignoredDirs.join('、')}；跳过符号链接 ${r.links}，已生成总结 ${r.generated}`,
    `与索引相比：新增 ${r.changes.added}，移除 ${r.changes.removed}，变化 ${r.changes.changed}`,
  ];
  for (const note of r.notes.slice(0, 8)) lines.push(`  ${note.date ?? '无日期'}  ${note.path}`);
  if (r.files > 8) lines.push(`  另有 ${r.files - 8} 份，使用 --json 查看完整清单。`);
  for (const item of r.warnings.slice(0, 20)) lines.push(`警告：${item}`);
  if (r.warnings.length > 20) lines.push(`另有 ${r.warnings.length - 20} 条警告。`);
  return clean(lines.join('\n'));
}

export function layoutSample(r: Report): string {
  // No vault, exclusion rules, warnings, YAML values, body excerpts or link targets.
  const sample: string[][] = [];
  const seen = new Set<string>();
  for (const n of r.notes) {
    const key = `${n.path.split('/', 1)[0]}:${n.dateSource}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sample.push([clean(n.path).slice(0, 96), clean(n.dateSource).slice(0, 40)]);
    if (sample.length === 12) break;
  }
  return JSON.stringify({ files: r.files, markdown: r.markdown, txt: r.txt, coverage: r.coverage,
    layouts: r.layouts, templates: r.templates, indexes: r.indexes, linked: r.linked, sample });
}
