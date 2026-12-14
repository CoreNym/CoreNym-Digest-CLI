#!/usr/bin/env node
import { Command, CommanderError } from 'commander';
import { readFileSync } from 'node:fs';
import { login, logout, status } from './auth.ts';
import { readConfig, saveConfig, settingsFile, validate } from './config.ts';
import { templates } from './digest.ts';
import { guide, initialize } from './guide.ts';
import { advise, chooseVault, layout, list } from './layout.ts';
import { panel, pickTheme, setup } from './panel.ts';
import { kinds, period } from './period.ts';
import { review } from './review.ts';
import { cancelled, clean, listenForCancel, message } from './runtime.ts';
import { clearIndex, formatReport, root, scan } from './scan.ts';
import { terminal } from './ui.ts';
import type { Config } from './types.ts';

const json = process.argv.includes('--json');
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url),'utf8')).version;
const program = new Command().name('corenym-digest').version(version)
  .description('CoreNym Digest · 按日期回顾本地知识库。无参数打开面板，首次使用进入设置。')
  .option('--vault <path>', '本次知识库根目录')
  .option('--provider <name>', 'local | chatgpt | api，不自动切换')
  .option('--template <name>', 'brief | work | study | 自定义 .md')
  .option('--theme <name>', 'pink | teal | blue | purple | mono | auto | ansi:0–255')
  .option('--timezone <zone>', 'IANA 时区，例如 Asia/Shanghai')
  .option('--week-start <day>', '本周起始日 1–7', Number)
  .option('--include <dirs>', '扫描目录，逗号分隔')
  .option('--exclude <glob>', '追加忽略规则，可重复', (s:string,prev:string[]=[]) => [...prev,s])
  .option('--date-fields <keys>', '日期字段，逗号分隔')
  .option('--filename <mask>', 'auto | none | YYYYMMDD 等日期格式')
  .option('--txt', '包含 TXT').option('--content-date', '识别正文日期').option('--mtime','缺少日期时使用修改时间')
  .option('--max-chars <n>', '每次 AI 请求字符上限', Number)
  .option('--output-dir <dir>', '知识库相对输出目录')
  .option('--naming <pattern>', '保存命名，例如 {period}-{type}.md')
  .option('--output <path>', '主动导出 Markdown，先预览后确认')
  .option('--save', '主动保存到知识库').option('--copy', '复制总结到剪贴板')
  .option('--wiki', '使用 Wiki Links').option('--dry-run','只预览来源与计划，不联网或写入')
  .option('--send', '授权本次远程发送，可能产生费用；建议先 --dry-run')
  .option('--yes','仅已允许自动保存时免新建文件确认，不授权发送')
  .option('--json', '机器可读结果，禁用交互')
  .addHelpText('after', '\n示例：corenym-digest week 2026-W50 --dry-run\n      corenym-digest month 2026-12 --provider local --json\n      corenym-digest day 2026-12-14 --provider api --send')
  .exitOverride().configureOutput({ writeErr: () => {} });

function print(value: unknown) {
  if (value === undefined) return;
  console.log(json ? JSON.stringify(value) : clean(typeof value === 'string' ? value : JSON.stringify(value,null,2)));
}

async function execute(command: string, arg?: string) {
  const o = program.opts();
  const saved = await readConfig();
  const ui = terminal(json,validate({...saved,theme:o.theme ?? saved.theme}).theme);
  if (!ui.interactive && ['', 'config', 'setup'].includes(command)) {
    print(program.helpInformation()); return;
  }
  const isReview = kinds.some(k => k === command);
  const isScan = command === 'scan' || command === 'rescan';
  if (o.dryRun && !isReview && !isScan) throw new Error('--dry-run 仅用于扫描或回顾。');
  if ((o.send || o.output || o.save || o.copy || o.yes) && !isReview && !(isScan && arg === 'ai' && o.send)) throw new Error('请在具体回顾命令中使用发送、保存或复制参数。');
  const updates: Partial<Config> = {};
  for (const key of ['provider','template','theme','timezone','weekStart','filename','txt','contentDate','mtime','maxChars','wiki','outputDir','naming'] as const) {
    if (o[key] !== undefined) Object.assign(updates,{[key]:o[key]});
  }
  if (o.include !== undefined) updates.include = list(o.include);
  if (o.exclude) updates.exclude = [...saved.exclude,...o.exclude];
  if (o.dateFields !== undefined) updates.dateFields = list(o.dateFields);
  if (o.vault) {
    updates.vault = await root(o.vault);
    if (updates.vault !== saved.vault) {
      updates.autoSave = false;
      updates.outputDir ??= '';
      updates.include ??= [];
    }
  }
  const c = validate({...saved,...updates});
  if (isReview || isScan || command === 'cache clear') {
    if (!c.vault) throw new Error('尚未选择知识库。请运行 setup 或传入 --vault <path>。');
    c.vault = await root(c.vault);
  }
  if (isReview) {
    const result = await review(c,period(c,command as typeof kinds[number],arg),ui,o);
    if (json) print(result);
    return;
  }
  if (isScan) {
    if (arg && arg !== 'ai') throw new Error('扫描仅支持可选参数 ai。');
    const report = await scan(c,!o.dryRun);
    if (!json) ui.log(formatReport(report));
    const suggestion = arg === 'ai' && !o.dryRun ? await advise(c,report,ui,o.send) : undefined;
    if (json) print({...report,suggestion});
    return;
  }
  switch (command) {
    case '': case 'config': {
      if (Object.keys(updates).length) throw new Error('临时参数请用于具体回顾或 scan 命令。');
      const current = c.vault ? c : await setup(c,ui);
      if (current) await panel(current,program.helpInformation(),command === 'config');
      return;
    }
    case 'setup': {
      const next = await setup(c,ui);
      if (next && (await status(next)).sessionOnly) await panel(next,program.helpInformation());
      return;
    }
    case 'config show': print(saved); return;
    case 'config set': {
      if (!saved.vault || o.vault) throw new Error('请先运行 vault select 选择知识库，不在 config set 使用 --vault。');
      if (!Object.keys(updates).length) throw new Error('请通过选项提供要保存的配置，例如 config set --week-start 7。');
      await saveConfig(c);
      print(c); return;
    }
    case 'config layout': {
      if (!saved.vault) throw new Error('请先运行 setup。');
      const next = await layout(saved,ui);
      if (next) await saveConfig(next);
      return;
    }
    case 'vault select': {
      if (saved.vault) ui.log(`当前：${saved.vault}`);
      const dir = arg ?? o.vault;
      const selected = dir ? {...saved,vault:await root(dir),autoSave:false,include:[],outputDir:''} : await chooseVault(saved,ui);
      if (!selected) return;
      const next = ui.interactive ? await layout(selected,ui) : selected;
      if (next) {
        const report = await scan(next,true);
        await saveConfig(next);
        print(json ? {vault:next.vault,report} : formatReport(report));
      }
      return;
    }
    case 'theme': {
      const next = arg ? validate({...saved,theme:arg}) : await pickTheme(saved,ui);
      await saveConfig(next); print({theme:next.theme}); return;
    }
    case 'auth login': {
      ui.log(`当前接口：${saved.provider}`);
      const next = await login(saved,ui);
      await saveConfig(next);
      if ((await status(next)).sessionOnly) {
        ui.log('当前凭证仅在本次进程有效，退出后须重新授权。');
        if (next.vault) await panel(next,program.helpInformation());
      }
      return;
    }
    case 'auth logout': {
      await logout();
      await saveConfig({...saved,provider:'local'});
      print('已清除本地授权，改用本地模式。'); return;
    }
    case 'auth status': print(await status(saved)); return;
    case 'doctor': {
      let issue: string | undefined;
      try { if (c.vault) await root(c.vault); else issue = '请运行 setup 选择知识库。'; }
      catch (e) { issue = message(e); }
      const auth = await status(c);
      const ready = c.provider === 'local' || (c.provider === 'api' ? auth.apiKeyAvailable : auth.planAuthorized && (!auth.expired || auth.renewable));
      print({version,node:process.version,config:settingsFile,vault:c.vault,目录:issue ?? '可访问',provider:c.provider,auth,
        ...(!ready && {建议:'请运行 auth login 检查授权，或显式选择 --provider local。'})});
      if (issue || !ready) process.exitCode = 1;
      return;
    }
    case 'template list': print(templates); return;
    case 'template guide': print(await guide()); return;
    case 'template init': print(await initialize(arg!,ui)); return;
    case 'cache clear': await clearIndex(c); print('已清除当前知识库索引。'); return;
  }
}

function register(parent: Command, spec: string, description: string) {
  const cmd = parent.command(spec).description(description);
  const name = parent === program ? cmd.name() : `${parent.name()} ${cmd.name()}`;
  cmd.action(async () => execute(name,cmd.args[0]));
  return cmd;
}
program.action(async () => execute(''));
register(program,'setup','初始化或重新设置');
register(program,'today','今天');
register(program,'day <YYYY-MM-DD>','指定日');
register(program,'week [week]','本周、ISO 周或周起始日');
register(program,'month [YYYY-MM]','本月或指定月');
register(program,'year [YYYY]','今年或指定年');
register(program,'all','明确选择全部已扫描资料，含无日期文件');
register(program,'scan [ai]','扫描并更新索引，可选 AI 布局建议');
register(program,'rescan','重新扫描并显示变化');
register(program,'theme [name]','选择或设置主题');
register(program,'doctor','检查配置、目录和登录状态');
const config = register(program,'config','设置面板，show 查看，set 保存选项，layout 调整映射');
register(config,'set','持久保存本次配置选项；自动保存权限仅可在交互设置中开启');
register(config,'show','查看非敏感配置');
register(config,'layout','调整目录与日期规则');
const auth = program.command('auth').description('login 登录、status 状态、logout 登出');
register(auth,'login','选择服务或重新授权');
register(auth,'logout','登出并清除本地凭证');
register(auth,'status','查看登录与套餐权限');
register(program.command('vault').description('select 选择知识库'),'select [path]','选择知识库并保存');
register(program.command('cache').description('clear 清除本地索引'),'clear','清除当前索引');
const template = program.command('template').description('list 总结模板、guide 搭建指南、init 初始化空目录');
register(template,'list','查看可用模板');
register(template,'guide','查看知识库指南');
register(template,'init <path>','确认后创建空模板');

listenForCancel();
try { await program.parseAsync(); }
catch (e) {
  if (!(e instanceof CommanderError && !e.exitCode)) {
    const error = e instanceof CommanderError ? '命令参数有误，请运行 --help 查看用法。' : message(e);
    if (json) print({error}); else console.error(error);
    process.exitCode = cancelled(e) ? 130 : 1;
  }
}
