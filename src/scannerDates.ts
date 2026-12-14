import { basename, extname } from 'node:path';
import { DateTime } from 'luxon';
import { isMap, isScalar, parseDocument } from 'yaml';
import type { Config, Note } from './types.ts';

// Never infer a day from a year or month alone, even after a failed full match.
const auto = /(?<!\d)(?<YYYY>\d{4})(?<sep>[-_.]?)(?<MM>\d{2})\k<sep>(?<DD>\d{2})(?!\d)/g;
const timestamp = /(?<!\d)\d{4}[-./]\d{1,2}[-./]\d{1,2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?!\d)/g;

function calendar(value: string, zone: string): string | null {
  const match = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})(.*)$/.exec(value);
  if (!match || match[1] === '0000') return null;
  const iso = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  const time = match[4].replace(/^[ t]/, 'T').replace(/ ([+-])/, '$1');
  if (time && !/^T\d\d:\d\d/.test(time)) return null;
  const date = DateTime.fromISO(iso + time, { zone: time ? zone : 'utc' });
  return date.year >= 1 && date.year <= 9999 ? date.toISODate() : null;
}

export function metadataParser(c: Config, warnings: string[]) {
  let filename: RegExp | undefined;
  if (c.filename === 'auto') filename = auto;
  else if (c.filename !== 'none') {
    const literal = c.filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = literal.replace(/YYYY|MM|DD/g, token => `(?<${token}>\\d{${token.length}})`);
    filename = new RegExp(`(?<!\\d)${pattern}(?!\\d)`, 'g');
  }

  return (note: Note, header: string): boolean => {
    let body = header;
    const opening = /^---[ \t]*\r?\n/.exec(header);
    if (opening) {
      const rest = header.slice(opening[0].length);
      const closing = /^(?:---|\.\.\.)[ \t]*\r?$/m.exec(rest);
      if (!closing) {
        // A generated summary with a long source list can exceed the header limit.
        if (/^type:[ \t]*['"]?corenym-digest['"]?[ \t]*(?:#.*)?\r?$/mi.test(rest)) return false;
        warnings.push(`${note.path}：文件头未找到 frontmatter 结束标记，请检查格式。`);
        body = '';
      } else {
        body = rest.slice(closing.index + closing[0].length);
        const doc = parseDocument(rest.slice(0, closing.index), { logLevel: 'silent', prettyErrors: false });
        if (doc.errors.length) warnings.push(`${note.path}：请检查 YAML 格式，未使用异常日期字段。`);
        if (isMap(doc.contents)) {
          const fields = new Map<string, string>();
          for (const { key, value } of doc.contents.items) {
            if (!isScalar(key) || typeof key.value !== 'string' || !isScalar(value)) continue;
            const name = key.value.toLowerCase();
            const raw = String(value.value ?? '').trim();
            if (name === 'type' && raw.toLowerCase() === 'corenym-digest') return false;
            fields.set(name, raw);
          }
          if (!doc.errors.length) for (const name of c.dateFields) {
            const raw = fields.get(name.toLowerCase());
            if (!raw) continue;
            const date = calendar(raw, c.timezone);
            if (date) {
              note.date = date;
              note.dateSource = `frontmatter:${name}`;
              return true;
            }
            warnings.push(`${note.path}：日期字段 ${name} 无效，请使用 YYYY-MM-DD 或 ISO 时间戳。`);
          }
        }
      }
    }

    const candidates: [string, string, RegExp][] = [];
    if (filename) candidates.push(['filename', basename(note.path, extname(note.path)), filename]);
    if (c.contentDate) candidates.push(['content', body, timestamp]);
    for (const [source, text, pattern] of candidates) {
      let invalid = false;
      for (const match of text.matchAll(pattern)) {
        const g = match.groups;
        const date = calendar(g ? `${g.YYYY}-${g.MM}-${g.DD}` : match[0], c.timezone);
        if (!date) {
          if (!invalid) warnings.push(`${note.path}：${source === 'content' ? '正文' : '文件名'}日期无效，请检查年月日。`);
          invalid = true;
        } else if (!note.date) {
          note.date = date;
          note.dateSource = source;
        } else if (date !== note.date) {
          warnings.push(`${note.path}：存在多个日期，已用第一个有效日期，请核对或指定日期字段。`);
          break;
        }
      }
      if (note.date) return true;
    }
    if (c.mtime) {
      note.date = DateTime.fromMillis(note.mtimeMs, { zone: c.timezone }).toISODate();
      note.dateSource = 'mtime';
    }
    return true;
  };
}
