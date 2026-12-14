import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parse } from 'yaml';
import clipboard from 'clipboardy';
import { defaults } from '../src/config.ts';
import { deliver, render, target } from '../src/export.ts';
import type { Note, Period, UI } from '../src/types.ts';

const week: Period = { kind: 'week', label: '2025-W01', start: '2024-12-30', end: '2025-01-05' };
const notes: Note[] = ['Journal/z #1(2).md', 'Journal/a.md'].map(path => ({
  path, date: week.start, dateSource: 'date', mtimeMs: 0, size: 10,
}));

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'digest-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = join(dir, '笔记 space');
  await mkdir(vault);
  const config = { ...defaults(), vault };
  const logs: string[] = [];
  const ui: UI = {
    interactive: false,
    log(text) { logs.push(text); },
    async input() { throw new Error('unexpected input'); },
    async choose() { throw new Error('unexpected menu'); },
    async confirm() { throw new Error('unexpected confirmation'); },
    async password() { throw new Error('unexpected password'); },
  };
  return { config, ui, logs, dir, vault };
}

test('file paths, YAML, and source numbers retain citation order across a year boundary', async t => {
  const { config, vault } = await setup(t);
  const c = { ...config, outputDir: 'Monthly reports', model: 'private-setting' };
  const file = target(c, week);
  assert.equal(file, join(vault, 'Monthly reports', '2025-W01-周总结.md'));
  const text = render(c, week, notes, '事件 [2]', file);
  const [, yaml, content] = text.split(/^---$/m);
  const metadata = parse(yaml);
  assert.equal(metadata.type, 'corenym-digest');
  assert.equal(metadata.period, week.label);
  assert.deepEqual(metadata.sources, notes.map(n => n.path));
  assert.doesNotMatch(text, /private-setting|\[\[/);
  assert.ok(content.includes('(../Journal/z%20%231%282%29.md)'));
  assert.match(content, /\[1\].*z #1.*2024-12-30\n.*\[2\].*a\.md/);
  const terminal = render(c, week, notes, '事件 [2]');
  assert.match(terminal, /^# .*周总结\n\n事件 \[2\]/);
  assert.doesNotMatch(terminal, /corenym-digest/);
  assert.ok(render({ ...c, wiki: true }, week, notes, '', file).includes('[[Journal/a]]'));
});

test('clipboard delivery preserves sources and never turns failure into a file write', async t => {
  const { config, ui, vault } = await setup(t);
  let text = '';
  const write = t.mock.method(clipboard,'write',async (value: string) => { text = value; });
  const result = await deliver(config,week,notes,'来自 [1]',ui,{copy:true});
  assert.equal(result.copied,true);
  assert.match(text,/来自 \[1\][\s\S]*Journal\/z/);
  write.mock.mockImplementation(async () => { throw new Error('unavailable'); });
  assert.equal((await deliver(config,week,notes,'body',ui,{copy:true})).copied,false);
  assert.deepEqual(await readdir(vault),[]);
});

test('noninteractive writes need an action and both permissions, even for explicit output', async t => {
  const { dir, vault, config, ui } = await setup(t);
  const output = join(dir, 'outside', 'report.md');
  for (const action of [{ output }, { save: true }]) {
    for (const [yes, autoSave] of [[true, false], [false, true], [false, false]]) {
      const result = await deliver({ ...config, autoSave }, week, notes, 'body', ui, { ...action, yes });
      assert.equal(result.file, undefined);
    }
  }
  config.autoSave = true;
  await deliver(config, week, notes, 'body', ui, { yes: true });
  assert.deepEqual(await readdir(vault), []);
  assert.deepEqual(await readdir(dir), ['笔记 space']);
  const opts = { output, yes: true };
  assert.equal((await deliver(config, week, notes, 'original', ui, opts)).file, output);
  const original = await readFile(output, 'utf8');
  assert.match(original, /original/);
  assert.equal((await deliver(config, week, notes, 'different', ui, opts)).file, undefined);
  assert.equal(await readFile(output, 'utf8'), original);
});

test('interactive post-action asks for an export path and previews before creating any directories', async t => {
  const { config, ui, logs, dir } = await setup(t);
  const file = join(dir, 'out', 'result.md');
  ui.interactive = true;
  ui.choose = async () => 2;
  ui.input = async () => file;
  ui.confirm = async (_, initial) => {
    assert.equal(initial, false);
    assert.ok(logs.join('\n').includes(file));
    assert.match(logs.join('\n'), /type: corenym-digest[\s\S]*preview me/);
    return false;
  };
  assert.deepEqual(await deliver(config, week, notes, 'preview me', ui, { yes: true }), {});
  assert.deepEqual(await readdir(dir), ['笔记 space']);
});

for (const action of ['追加', '比较后替换']) {
  test(`${action}: --yes never bypasses conflict resolution, final preview or backup`, async t => {
    const { config, ui, logs, vault } = await setup(t);
    const file = target(config, week);
    const old = '---\ntitle: old\n---\n\n原文';
    await writeFile(file, old);
    config.autoSave = true;
    ui.interactive = true;
    ui.choose = async (_, choices) => choices.indexOf(action);
    ui.confirm = async () => {
      assert.equal(await readFile(file, 'utf8'), old);
      assert.deepEqual(await readdir(vault), ['2025-W01-周总结.md']);
      const preview = logs.join('\n');
      assert.ok(preview.includes(old) && preview.includes('新内容'));
      return true;
    };
    const result = await deliver(config, week, notes, '新内容', ui, { save: true, yes: true });
    assert.equal(result.file, file);
    const backup = (await readdir(vault)).find(name => name.includes('.bak-'));
    assert.ok(backup);
    assert.equal(await readFile(join(vault, backup), 'utf8'), old);
    const content = await readFile(file, 'utf8');
    assert.match(content, /新内容/);
    if (action === '追加') {
      assert.ok(content.startsWith(old));
      assert.doesNotMatch(content, /type: corenym-digest/);
    } else {
      assert.match(content, /^---\n[\s\S]*type: corenym-digest/);
      assert.ok(!content.includes(old));
    }
  });
}

test('save as stays in vault and regenerates relative links for its final directory', async t => {
  const { config, ui, vault, dir } = await setup(t);
  const original = target(config, week);
  await writeFile(original, 'original');
  ui.interactive = true;
  ui.choose = async (_, choices) => choices.indexOf('另存为');
  ui.input = async () => join(dir, 'escape.md');
  const opts = { save: true, yes: true };
  config.autoSave = true;
  await assert.rejects(deliver(config, week, notes, 'body', ui, opts), /知识库/);
  ui.input = async () => 'nested/report.md';
  ui.confirm = async () => true;
  const result = await deliver(config, week, notes, 'body', ui, opts);
  assert.equal(result.file, join(vault, 'nested', 'report.md'));
  assert.ok((await readFile(result.file!, 'utf8')).includes('(../Journal/a.md)'));
  assert.equal(await readFile(original, 'utf8'), 'original');
});

test('a symlink ancestor cannot redirect even a missing nested vault directory', async t => {
  const { config, ui, vault, dir } = await setup(t);
  const outside = join(dir, 'elsewhere');
  await mkdir(outside);
  await symlink(outside, join(vault, 'reports'), 'junction');
  config.outputDir = 'reports/nested';
  config.autoSave = true;
  await assert.rejects(deliver(config, week, notes, 'body', ui, { save: true, yes: true }), /知识库/);
  assert.deepEqual(await readdir(outside), []);
});

test('declining replacement or changing the original during confirmation leaves no backup', async t => {
  const { config, ui, vault } = await setup(t);
  const file = target(config, week);
  await writeFile(file, 'old');
  ui.interactive = true;
  ui.choose = async (_, choices) => choices.indexOf('比较后替换');
  ui.confirm = async () => false;
  assert.deepEqual(await deliver(config, week, notes, 'body', ui, { save: true }), {});
  assert.equal(await readFile(file, 'utf8'), 'old');
  ui.confirm = async () => {
    await writeFile(file, 'edited externally');
    return true;
  };
  await assert.rejects(deliver(config, week, notes, 'body', ui, { save: true }), /变化/);
  assert.equal(await readFile(file, 'utf8'), 'edited externally');
  assert.deepEqual(await readdir(vault), ['2025-W01-周总结.md']);
});

test('auto-save permits fresh nested vault output only when --yes is specified', async t => {
  const { config, ui } = await setup(t);
  config.outputDir = 'summaries/weekly';
  config.autoSave = true;
  ui.interactive = true;
  ui.confirm = async () => false;
  assert.deepEqual(await deliver(config, week, notes, 'first', ui, { save: true }), {});
  const { file } = await deliver(config, week, notes, 'second', ui, { save: true, yes: true });
  assert.equal(file, target(config, week));
  const text = await readFile(file!, 'utf8');
  assert.match(text, /second/);
  assert.ok(text.includes('(../../Journal/a.md)'));
});

test('a concurrent creator wins without its file being overwritten or backed up', async t => {
  const { config, ui, vault } = await setup(t);
  const file = target(config, week);
  ui.interactive = true;
  ui.confirm = async () => {
    await writeFile(file, 'concurrent');
    return true;
  };
  await assert.rejects(deliver(config, week, notes, 'body', ui, { save: true }), /变化/);
  assert.equal(await readFile(file, 'utf8'), 'concurrent');
  assert.deepEqual(await readdir(vault), ['2025-W01-周总结.md']);
});
