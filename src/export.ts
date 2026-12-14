import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import clipboard from 'clipboardy';
import { stringify } from 'yaml';
import { expand } from './config.ts';
import { clean, signal } from './runtime.ts';
import type { Config, Note, Period, UI } from './types.ts';
import { commit, destination, readOriginal, within } from './write.ts';

export interface DeliverOptions {
  output?: string;
  save?: boolean;
  yes?: boolean;
  copy?: boolean;
}

const titles = { today: '总结', day: '总结', week: '周总结', month: '月总结', year: '年总结', all: '总结' };

/** Suggested vault path only. A dry run need not create or resolve directories. */
export function target(c: Config, p: Period): string {
  const root = expand(c.vault);
  const name = c.naming.replaceAll('{period}', p.label).replaceAll('{type}', titles[p.kind]);
  const file = path.resolve(root, c.outputDir, name);
  if (path.isAbsolute(c.outputDir) || /[/\\]/.test(name) || !within(root, file)) {
    throw new Error('请使用知识库内的相对输出目录和不含路径的文件名。');
  }
  return file;
}

function sourceLink(source: string, wiki: boolean, vault: string, directory?: string) {
  if (wiki && !/[\[\]#|^]/.test(source)) return `[[${source.replace(/\.md$/i, '')}]]`;
  if (!directory) return source;
  const relative = path.relative(directory, path.resolve(vault, source));
  const label = source.replace(/[\\[\]<>*_`]/g, '\\$&');
  if (path.isAbsolute(relative)) return label; // Different Windows drives.
  const url = relative.split(path.sep).map(part => encodeURIComponent(part).replaceAll('(', '%28').replaceAll(')', '%29')).join('/');
  return `[${label}](${url})`;
}

function markdown(c: Config, p: Period, notes: Note[], body: string, file?: string, append = false, root?: string) {
  const title = `${p.label} ${titles[p.kind]}`;
  const vault = expand(c.vault);
  const dir = file && path.dirname(file);
  const sources = notes.map(n => clean(path.isAbsolute(n.path) ? path.relative(vault, n.path) : n.path)
    .split(path.sep).join('/').replace(/[\r\n]/g, ' '));
  const list = sources.map((source, i) => `- [${i + 1}] ${sourceLink(source, c.wiki, root ?? vault, dir)} · ${notes[i].date ?? '无日期'}`);
  const content = `# ${title}\n\n${clean(body).trimEnd()}\n\n## 来源\n\n${list.join('\n') || '（无）'}\n`;
  if (!file || append) return content;
  const yaml = stringify({
    title, type: 'corenym-digest', period: p.label, start: p.start, end: p.end,
    created: new Date().toISOString(), provider: c.provider, sources,
  }, { lineWidth: 0 });
  return `---\n${yaml}---\n\n${content}`;
}

/** Terminal and clipboard share Markdown; only file exports include YAML. */
export function render(c: Config, p: Period, notes: Note[], body: string, file?: string): string {
  return markdown(c, p, notes, body, file);
}

/** Called after displaying the result. No action is implied by --yes. */
export async function deliver(c: Config, p: Period, notes: Note[], body: string, ui: UI, opts: DeliverOptions): Promise<{ file?: string; copied?: boolean }> {
  signal.throwIfAborted();
  let { save, output, copy } = opts;
  if (save && output !== undefined) throw new Error('--output 和 --save 不能同时使用。');
  if (!save && output === undefined && !copy && ui.interactive) {
    const choice = await ui.choose('总结已显示，接下来要做什么？', ['完成', '复制到剪贴板', '导出文件', '保存到知识库'], 0);
    if (choice === 1) copy = true;
    if (choice === 2) output = await ui.input('导出文件路径（留空取消）');
    if (choice === 3) save = true;
  }
  const result: { file?: string; copied?: boolean } = {};
  if (copy) {
    try {
      await clipboard.write(render(c, p, notes, body));
      result.copied = true;
      ui.log('已复制到剪贴板。');
    } catch {
      result.copied = false;
      ui.log('无法访问系统剪贴板，请手动复制或导出文件。');
    }
  }
  if (!save && !output?.trim()) return result;
  const automatic = opts.yes === true && c.autoSave === true;
  if (!ui.interactive && !automatic) {
    ui.log('未写入：非交互导出需先启用自动保存并指定 --yes。');
    return result;
  }
  const vault = expand(c.vault);
  const root = await realpath(vault);
  let file = save ? target(c, p) : expand(output!);
  let skipConfirm = automatic;
  for (;;) {
    if (save && !within(vault, file)) throw new Error('另存为路径必须在知识库内。');
    const dest = await destination(file, save ? root : undefined);
    let action = '新建';
    let original: { text: string; backup: string } | undefined;
    if (dest.stat) {
      if (!ui.interactive) {
        ui.log(`文件已存在，未覆盖：${file}。请另选路径或在交互终端比较。`);
        return result;
      }
      skipConfirm = false;
      const choice = await ui.choose(`文件已存在：${file}`, ['跳过', '追加', '比较后替换', '另存为'], 0);
      if (choice === 3) {
        const alternate = await ui.input('另存为路径（相对于原目标目录，留空取消）');
        if (!alternate.trim()) return result;
        file = /^~([/\\]|$)/.test(alternate) ? expand(alternate) : path.resolve(path.dirname(file), alternate);
        continue;
      }
      if (choice !== 1 && choice !== 2) return result;
      action = choice === 1 ? '追加' : '替换';
      original = { text: await readOriginal(dest), backup: `${file}.bak-${randomUUID()}` };
      if (choice === 2) ui.log(`比较 · 现有内容：\n${clean(original.text)}`);
    }
    const prefix = action === '追加' ? original?.text : undefined;
    const added = markdown(c, p, notes, body, dest.resolved, !!prefix, root);
    const content = prefix ? `${prefix}${prefix.endsWith('\n') ? '\n' : '\n\n'}${added}` : added;
    ui.log(`目标文件：${file}`);
    if (dest.resolved !== file) ui.log(`实际路径：${dest.resolved}`);
    if (original) ui.log(`确认后备份至：${original.backup}`);
    ui.log(`${action}预览：\n${clean(content)}`);
    if (!skipConfirm && !await ui.confirm(`确认${action}？`, false)) return result;
    await commit(dest, content, original);
    ui.log(`已写入：${file}`);
    return { ...result, file };
  }
}
