import { connect } from './auth.ts';
import { prepare } from './digest.ts';
import { deliver, render, target } from './export.ts';
import { expand } from './config.ts';
import { period } from './period.ts';
import { clean, signal } from './runtime.ts';
import { loadSources, scan } from './scan.ts';
import type { Config, Period, UI } from './types.ts';

export interface ReviewOptions {
  dryRun?: boolean; send?: boolean; json?: boolean; copy?: boolean; output?: string;
  save?: boolean; yes?: boolean; trial?: boolean;
}

export function service(c: Config) {
  switch (c.provider) {
    case 'chatgpt': return 'ChatGPT 套餐（受账户、地区、应用上限及已允许的 credits 约束）';
    case 'api': return `自备 API · ${c.baseUrl} · ${c.model}（按服务商计费）`;
    case 'local': return '本地结构统计（不调用 AI）';
  }
}
export function range(p: Period) {
  return p.kind === 'all' ? '全部扫描资料（含无日期文件）' : `${p.start} 至 ${p.end}`;
}

export async function review(c: Config, p: Period, ui: UI, opts: ReviewOptions) {
  if (opts.output && opts.save) throw new Error('--output 和 --save 不能同时使用。');
  const report = await scan(c);
  let notes = report.notes.filter(n => p.kind === 'all' || (n.date && n.date >= p.start && n.date <= p.end));
  const common = { vault:c.vault, timezone:c.timezone, provider:c.provider, warnings:report.warnings };
  if (!opts.json || opts.send) {
    ui.log(`${range(p)} · ${c.timezone} · ${service(c)}\n知识库：${c.vault}`);
    for (const warning of report.warnings) ui.log(`注意：${warning}`);
  }
  if (!notes.length) {
    const message = `${range(p)} 没有符合条件的资料。请检查日期映射或执行 scan。`;
    if (!opts.json) ui.log(message);
    if (!ui.interactive || opts.dryRun || opts.trial || !report.notes.length || !await ui.confirm('改为回顾全部已扫描资料（含无日期文件）？')) {
      return { ...common, period:p, sources:[], message };
    }
    p = period(c, 'all');
    notes = report.notes;
    ui.log(range(p));
  }
  const sources = await loadSources(c, notes);
  const plan = await prepare(c, p, sources);
  const output = opts.output ? expand(opts.output) : opts.save ? target(c,p) : undefined;
  const preview = { ...common, period:p, sources:notes, characters:plan.characters, requests:plan.requests,
    template:c.template, maxChars:c.maxChars, output:output ?? null, copy:!!opts.copy };
  const remote = c.provider !== 'local';
  if (!opts.json || (remote && opts.send && !opts.dryRun)) {
    ui.log(`来源 ${notes.length} 份 · 正文约 ${plan.characters} 字符\n${notes.map((n,i) => `[${i+1}] ${n.date ?? '无日期'}  ${n.path}`).join('\n')}`);
    if (remote) ui.log(`预计 ${plan.requests} 次 AI 请求 · 每次上限 ${c.maxChars} 字符 · 模板：\n${plan.template}\n排除敏感文件请取消后使用 --exclude。`);
    ui.log(`输出：${output ?? '仅显示，不写文件'}${opts.copy ? ' · 复制到剪贴板' : ''}`);
  }
  if (opts.dryRun) return preview;
  if (remote && !opts.send && !ui.interactive) throw new Error('尚未授权发送。先使用 --dry-run 检查来源，再以 --send 明确授权本次请求，或 --provider local。');
  if (ui.interactive && !(remote && opts.send) && !await ui.confirm(remote ? `确认将上述资料和模板发送到 ${service(c)}？` : '生成本地回顾？', !remote)) return;
  signal.throwIfAborted();
  const complete = remote ? await connect(c, ui) : undefined;
  let count = 0;
  const body = clean(await plan.run(complete && (async (instructions, input) => {
    signal.throwIfAborted();
    ui.log(`正在生成 ${++count}/${plan.requests} …`);
    return complete(instructions, input);
  })));
  signal.throwIfAborted();
  const markdown = render(c, p, notes, body);
  if (!opts.json) ui.log(markdown);
  const delivered = opts.trial ? {} : await deliver(c,p,notes,body,ui,opts);
  return { ...preview, markdown, ...delivered, ...(output && { written: !!delivered.file }) };
}
