import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expand } from './config.ts';
import { signal } from './runtime.ts';
import type { UI } from './types.ts';

export function guide() {
  return readFile(new URL('../knowledge-base-template/README.md', import.meta.url), 'utf8');
}

export async function initialize(path: string, ui: UI) {
  if (!path.trim()) throw new Error('请输入新目录路径。');
  const folder = expand(path);
  const year = new Date().getFullYear();
  const dirs = ['Journal', `Journal/${year}`, 'Projects', 'Knowledge', 'Resources', 'Templates', 'Summaries', `Summaries/${year}`];
  ui.log(`创建于 ${folder}\nREADME.md、${dirs.join('、')}（遇到同名项停止）`);
  if (!await ui.confirm('确认初始化空模板？')) return;
  const created: string[] = [];
  const text = await guide();
  try {
    for (const dir of ['', ...dirs]) {
      signal.throwIfAborted();
      const dest = join(folder, dir);
      try { await mkdir(dest); created.push(dest); }
      catch (e) {
        if (dir || (e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
    signal.throwIfAborted();
    await writeFile(join(folder, 'README.md'), text, { flag: 'wx', mode: 0o600 });
    return folder;
  } catch (e) {
    for (const dir of created.reverse()) await rmdir(dir).catch(() => {});
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('目标存在同名文件或目录，请改用新位置。');
    throw e;
  }
}
