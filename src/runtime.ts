import { stripVTControlCharacters } from 'node:util';

const controller = new AbortController();
export const signal = controller.signal;
export function listenForCancel() {
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
}

export function clean(s: string): string {
  return stripVTControlCharacters(s)
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\b(?:sk-[\w-]{10,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[已隐藏]')
    .replace(/((?:bearer\s+|(?:api[_-]?key|access_token|refresh_token|id_token)["']?\s*[:=]\s*["']?))[^\s,;"']+/gi, '$1[已隐藏]');
}

export function cancelled(e: unknown) {
  return signal.aborted || (e instanceof Error && ['ExitPromptError', 'AbortPromptError', 'AbortError'].includes(e.name));
}
export function message(e: unknown) {
  if (cancelled(e)) return '已取消。';
  return clean(e instanceof Error ? e.message : '操作未完成，请运行 doctor 检查。');
}
