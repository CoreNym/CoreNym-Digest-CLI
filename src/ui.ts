import { confirm, input, password, search } from '@inquirer/prompts';
import { clean, signal } from './runtime.ts';
import type { UI } from './types.ts';

const colors: Record<string, number> = { pink: 205, teal: 37, blue: 69, purple: 141 };
export function terminal(json: boolean, color: string): UI {
  const interactive = Boolean(!json && process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== 'dumb');
  const depth = interactive && color !== 'mono' && process.env.NO_COLOR === undefined ? process.stdout.getColorDepth() : 1;
  const index = color === 'auto' ? (Number(process.env.COLORFGBG?.split(';').pop()) > 6 ? 125 : 205)
    : colors[color] ?? Number(color.slice(5));
  const code = depth >= 8 ? `38;5;${index}` : ({teal:36,blue:34,purple:35} as Record<string,number>)[color] ?? 95;
  const accent = (s: string) => depth > 1 ? `\x1b[${code}m${s}\x1b[0m` : s;
  const theme = {
    prefix: accent('›'),
    style: {
      answer: accent, highlight: accent, searchTerm: accent, message: clean, help: clean, key: clean,
      defaultAnswer: (s: string) => `(${clean(s)})`,
      keysHelpTip: () => '↑↓ 选择 · 数字或文字筛选 · 回车确认',
      error: (s: string) => s === 'No results found' ? '未匹配，请按退格键修改' : clean(s),
    },
  };
  function requireTTY() {
    if (!interactive) throw new Error('此操作需要交互终端，请关闭 --json 并直接在终端运行。');
    return { signal };
  }
  return {
    interactive,
    log(s) {
      const text = clean(s);
      (json ? console.error : console.log)(text.startsWith('CoreNym') || text.startsWith('正在') ? accent(text) : text);
    },
    input(message, initial) { return input({ message, default: initial, theme }, requireTTY()); },
    password(message) { return password({ message, mask: '*', theme }, requireTTY()); },
    confirm(message, initial = false) {
      return confirm({ message, default: initial, transformer: yes => yes ? '是' : '否',
        theme: { ...theme, keywords: { error: () => '请输入 y 或 n。' } },
      }, requireTTY());
    },
    choose(message, choices, initial = 0) {
      const items = choices.map((s, i) => ({ name: `${i === choices.length - 1 && /^(退出|返回)/.test(s) ? 0 : i+1}. ${clean(s)}`, value:i }));
      return search<number>({ message, default: initial, pageSize: 12, theme,
        source(term) {
          if (!term) return items;
          if (/^\d+$/.test(term)) return items.filter(x => x.name.startsWith(term + '.'));
          return items.filter(x => x.name.toLowerCase().includes(term.toLowerCase()));
        },
      }, requireTTY());
    },
  };
}
