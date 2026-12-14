import { login, logout, status } from './auth.ts';
import { expand, saveConfig, themes, validate } from './config.ts';
import { chooseVault, layout } from './layout.ts';
import { period } from './period.ts';
import { review, range, service } from './review.ts';
import { cancelled, message } from './runtime.ts';
import { formatReport, scan } from './scan.ts';
import { terminal } from './ui.ts';
import type { Config, UI } from './types.ts';

export async function pickTheme(c: Config, ui: UI) {
  const n = await ui.choose('强调色', ['中性粉', '青绿', '蓝色', '紫色', '单色', '跟随终端', '自定义 ANSI'], themes.indexOf(c.theme) < 0 ? 6 : themes.indexOf(c.theme));
  return validate({...c, theme: themes[n] ?? `ansi:${await ui.input('ANSI 色号 0–255')}`});
}

async function preferences(c: Config, ui: UI, first = false) {
  const next = {...c};
  const dir = await ui.input('保存到知识库的相对目录（- 表示根目录，不自动写入）', c.outputDir || '-');
  next.outputDir = dir === '-' ? '' : dir;
  next.naming = await ui.input('文件名，{period} 表示时间，{type} 表示总结类型', c.naming);
  if (!first) {
    const keys = ['brief','work','study'];
    const i = await ui.choose('AI 总结模板', ['简洁回顾','工作 / 项目','学习','自定义 Markdown 文件'], Math.max(0,keys.indexOf(c.template)));
    next.template = keys[i] ?? expand(await ui.input('模板文件路径'));
    next.maxChars = Number(await ui.input('每次 AI 请求字符上限（4096–1000000）',String(c.maxChars)));
    next.wiki = await ui.confirm('改用 Wiki Links？', c.wiki);
    next.autoSave = await ui.confirm('允许以后用 --yes 跳过新文件保存确认？（仍须 --save 或 --output）');
  }
  return validate(next);
}

async function pickPeriod(c: Config, ui: UI) {
  const options = ['今天','指定日','本周','指定周','本月','指定月份','今年','指定年份','全部资料（含无日期）','返回'];
  const i = await ui.choose('时间范围',options);
  if (i === 9) return;
  const prompts: Record<number,string> = { 1:'YYYY-MM-DD',3:'YYYY-Www 或周起始日 YYYY-MM-DD',5:'YYYY-MM',7:'YYYY' };
  return period(c, (['today','day','week','week','month','month','year','year','all'] as const)[i], prompts[i] ? await ui.input(prompts[i]) : undefined);
}

export async function setup(c: Config, ui: UI) {
  ui.log('CoreNym Digest · 首次设置 / 重新设置\n本地只读扫描，索引不保存正文。远程发送与导出分别确认。Ctrl+C 取消。');
  if (c.vault) ui.log(JSON.stringify(c,null,2));
  const selected = await chooseVault(c,ui);
  if (!selected) return;
  const mapped = await layout(selected,ui);
  if (!mapped) return;
  let next = await preferences(mapped,ui,true);
  ui.log('AI 请求可能消耗套餐用量、已允许的 credits 或 API 费用。失败时停止，不会自动换用其他接口。');
  next = await login(next,ui);
  if (next.provider !== 'local' && await ui.confirm('需要在布局面板中进一步使用 AI 辅助识别吗？')) {
    next = await layout(next,ui) ?? next;
  }
  next = await pickTheme(next,ui);
  ui.log(JSON.stringify(next,null,2));
  if (!await ui.confirm('确认保存配置并建立本地索引？', true)) return;
  ui.log(formatReport(await scan(next,true)));
  await saveConfig(next);
  ui.log('配置已保存。常用命令：today、week、month、scan、config、doctor。');
  if (await ui.confirm('试运行一次？（只显示，不导出）')) {
    const p = await pickPeriod(next,ui);
    if (p) await review(next,p,ui,{trial:true});
  }
  return next;
}

export async function panel(c: Config, help: string, settings = false) {
  let p = period(c,'today');
  for (;;) {
    const ui = terminal(false,c.theme);
    ui.log(`CoreNym Digest · ${c.vault}`);
    ui.log(`${range(p)} · ${service(c)}`);
    try {
      const actions = ['生成总结并显示结果','选择时间范围','扫描 / 重新扫描知识库','选择或更换知识库','AI 接口与账户','外观主题','总结模板与导出设置','查看配置与帮助','目录布局、日期和时区','退出'];
      const action = await ui.choose(settings ? '设置' : '主面板',actions,settings ? 8 : 0);
      settings = false;
      let next: Config | undefined;
      switch (action) {
        case 0: await review(c,p,ui,{}); break;
        case 1: p = await pickPeriod(c,ui) ?? p; break;
        case 2: ui.log(formatReport(await scan(c,true))); break;
        case 3: {
          ui.log(`当前：${c.vault}`);
          const selected = await chooseVault(c,ui);
          if (selected) next = await layout(selected,ui);
          break;
        }
        case 4: {
          ui.log(`${service(c)}\n${JSON.stringify(await status(c),null,2)}`);
          const choice = await ui.choose('账户', ['登录 / 切换服务','登出并清除本地授权','返回']);
          if (choice === 0) next = await login(c,ui);
          if (choice === 1 && await ui.confirm('确认清除凭证？')) {
            await logout(); next = {...c,provider:'local'};
          }
          break;
        }
        case 5: next = await pickTheme(c,ui); break;
        case 6: next = await preferences(c,ui); break;
        case 7: ui.log(`${JSON.stringify(c,null,2)}\n${help}`); break;
        case 8: next = await layout(c,ui); break;
        default: return;
      }
      if (next) {
        if (action === 3 || action === 8) {
          ui.log(formatReport(await scan(next,true)));
          p = period(next,'today');
        }
        await saveConfig(next);
        c = next;
      }
    } catch (e) {
      if (cancelled(e)) throw e;
      ui.log(`操作未完成：${message(e)}`);
    }
  }
}
