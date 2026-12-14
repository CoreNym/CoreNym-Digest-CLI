import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { signal, clean } from './runtime.ts';
import type { Config } from './types.ts';

const win = process.platform === 'win32';
export const configDir = join(process.env.XDG_CONFIG_HOME || (win && process.env.APPDATA) || join(homedir(), '.config'), 'corenym-digest');
export const cacheDir = join(process.env.XDG_CACHE_HOME || (win && process.env.LOCALAPPDATA) || join(homedir(), '.cache'), 'corenym-digest');
export const settingsFile = join(configDir, 'config.json');
export const themes = ['pink', 'teal', 'blue', 'purple', 'mono', 'auto'];
export function expand(path: string) {
  return /^~([/\\]|$)/.test(path) ? resolve(homedir(), path.slice(2)) : resolve(path);
}

export function defaults(): Config {
  return {
    vault: '', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, weekStart: 1,
    include: [], exclude: [], dateFields: ['date', 'created', 'created_at', '日期'],
    filename: 'auto', contentDate: false, mtime: false, txt: false,
    outputDir: '', naming: '{period}-{type}.md', autoSave: false, wiki: false,
    provider: 'local', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini',
    theme: 'pink', template: 'brief', maxChars: 48000,
  };
}

const text = z.string().refine(s => clean(s) === s && !/[\r\n\t]/.test(s));
const relative = text.refine(s => !isAbsolute(s) && !/^[a-z]:|^\\|(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(s));
const schema = z.strictObject({
  vault: text, timezone: text.refine(zone => {
    try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; } catch { return false; }
  }), weekStart: z.int().min(1).max(7),
  include: z.array(relative), exclude: z.array(text), dateFields: z.array(text),
  filename: text.refine(mask => ['auto', 'none'].includes(mask) ||
    (['YYYY', 'MM', 'DD'].every(x => mask.split(x).length === 2) && !/[/\\]/.test(mask))),
  contentDate: z.boolean(), mtime: z.boolean(), txt: z.boolean(), outputDir: relative,
  naming: text.refine(name => name.includes('{period}') && /^[^<>:"/\\|?*]+\.md$/i.test(name)),
  autoSave: z.boolean(), wiki: z.boolean(), provider: z.enum(['api', 'chatgpt', 'local']),
  baseUrl: text.refine(value => {
    try {
      const u = new URL(value);
      return !u.username && !u.password && !u.search && !u.hash &&
        (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)));
    } catch { return false; }
  }),
  model: text.min(1), theme: text.refine(s => themes.includes(s) || (/^ansi:\d{1,3}$/.test(s) && Number(s.slice(5)) < 256)),
  template: text.min(1), maxChars: z.int().min(4096).max(1000000),
});

export function validate(c: Config): Config {
  const result = schema.safeParse(c);
  if (!result.success) throw new Error(`配置项无效：${result.error.issues.map(i => i.path.join('.') || '未知字段').join('、')}。请检查参数或 ${settingsFile}`);
  return result.data;
}

export async function writeJson(file: string, data: unknown) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600, signal });
    signal.throwIfAborted();
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }); }
}

export async function readConfig(): Promise<Config> {
  try {
    const data = JSON.parse(await readFile(settingsFile, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SyntaxError();
    return validate({ ...defaults(), ...data });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaults();
    if (error instanceof SyntaxError) throw new Error(`配置格式错误，请修复或移走 ${settingsFile} 后重新 setup。`);
    throw error;
  }
}

export async function saveConfig(c: Config) {
  await writeJson(settingsFile, validate(c));
}
