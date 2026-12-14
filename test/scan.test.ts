import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after, type TestContext } from 'node:test';

// config.ts resolves the cache location at import time. Keep it out of both
// the real user cache and every fixture vault, including on the first scan.
const home = await mkdtemp(join(tmpdir(), 'digest-scan-'));
after(() => rm(home, { recursive: true, force: true }));
const previous = process.env.XDG_CACHE_HOME;
process.env.XDG_CACHE_HOME = join(home, 'cache');
const { defaults, cacheDir } = await import('../src/config.ts');
const { scan, clearIndex, root, loadSources, layoutSample, formatReport, suggestVault } = await import('../src/scan.ts');
if (previous === undefined) delete process.env.XDG_CACHE_HOME;
else process.env.XDG_CACHE_HOME = previous;

async function fixture(t: TestContext, files: Record<string, string>) {
  const vault = await mkdtemp(join(home, '资料 '));
  t.after(() => rm(vault, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(vault, path)), { recursive: true });
    await writeFile(join(vault, path), text);
  }
  return { ...defaults(), vault, timezone: 'America/Los_Angeles' };
}

test('read-only mixed layout: opt-in data, generated files, metadata and coverage', async t => {
  const c = await fixture(t, {
    '2026/01 - January/2026-01-02.md': 'NOT_IN_REPORT [[PRIVATE_LINK]]',
    'Journal/20260101.MD': '---\nsummary: PRIVATE_FIELD\n---\n',
    'Projects/无日期.md': 'text', 'Projects/raw.txt': '2026-01-01',
    'Templates/default.md': '', 'node_modules/foo/README.md': '', 'assets/paper.md': '',
    '.obsidian/plugins/config.md': '', '.hidden.md': '', '附件/paper.md': '',
    '2026-01-04.md': '\uFEFF---\r\ntype: "corenym-digest" # export\r\n---\r\nold',
    'data.jpg': 'binary',
  });
  const before = await readdir(c.vault, { recursive: true });
  const report = await scan(c);
  assert.deepEqual(report.notes.map(n => n.path), ['Journal/20260101.MD', '2026/01 - January/2026-01-02.md', 'Projects/无日期.md']);
  assert.equal(report.coverage, 66.7);
  assert.deepEqual(report.dateRange, { start: '2026-01-01', end: '2026-01-02' });
  assert.match(formatReport(report), /年份\/月份目录/);
  assert.match(formatReport(report), /覆盖率 66.7%/);
  assert.equal(report.generated, 1);
  assert.equal(report.linked, 1);
  const sample = layoutSample(report);
  assert.ok(!sample.includes(report.vault));
  assert.doesNotMatch(JSON.stringify(report) + sample + formatReport(report), /NOT_IN_REPORT|PRIVATE_LINK|PRIVATE_FIELD/);
  assert.deepEqual(await readdir(c.vault, { recursive: true }), before);
  assert.deepEqual(await readdir(home), [c.vault.slice(home.length + 1)]);
});

test('literal includes prune siblings, name and glob exclusions also apply at load time', async t => {
  const c = await fixture(t, {
    'A/日记/one.txt': 'ok', 'A/日记/Private/note.md': '', 'A/日记/sub/x.tmp.md': '',
    'A/日记/ignore.md': '', 'A/日记-2/no.md': '', 'A/.hidden/a.md': '', 'A/日记/sub/yes.md': '',
    'A/.hidden/public/shared.md': '',
  });
  const opts = { ...c, txt: true, include: ['./A/日记/'], exclude: ['Private', '*.tmp.md', 'A/**/ignore.md'] };
  const { notes } = await scan(opts);
  assert.deepEqual(notes.map(n => n.path), ['A/日记/one.txt', 'A/日记/sub/yes.md']);
  assert.equal((await loadSources(opts, [notes[0]]))[0].text, 'ok');
  await assert.rejects(loadSources(c, [notes[0]]), /范围/);
  await assert.rejects(loadSources({ ...opts, exclude: ['**/sub/**'] }, [notes[1]]), /范围/);
  const overlap = await scan({ ...c, include: ['A', 'A/.hidden/public'] });
  assert.deepEqual(overlap.notes.filter(n => n.path.includes('.hidden')).map(n => n.path), ['A/.hidden/public/shared.md']);
  await assert.rejects(scan({ ...c, include: ['../escape'] }), /相对目录/);
});

test('YAML precedence and Unicode, zoned dates, body opt-in and filename masks', async t => {
  const c = await fixture(t, {
    '20260110.md': '---\n日期: 2026-01-02T00:30:00Z\ncreated: 2025-04-05\n---\n2024-03-22',
    'body.md': '---\nother: 2026-01-04\n---\n日志 2026-02-01T03:00:00+08:00',
    'draft [29.02.2024].md': '', '2026-02-29.md': '', '2025-06.md': '', '2024.md': '',
  });
  const opts = { ...c, dateFields: ['日期', 'created'], contentDate: true };
  const report = await scan(opts);
  assert.deepEqual(report.notes.filter(n => n.date).map(n => [n.date, n.dateSource]), [
    ['2026-01-01', 'frontmatter:日期'], ['2026-01-31', 'content'],
  ]);
  assert.ok(report.warnings.some(w => w.includes('2026-02-29.md')));
  const compact = await scan({ ...c, dateFields: [], filename: 'YYYYMMDD' });
  assert.deepEqual(compact.notes.filter(n => n.date).map(n => n.date), ['2026-01-10']);
  const custom = await scan({ ...c, dateFields: [], filename: '[DD.MM.YYYY]' });
  assert.deepEqual(custom.notes.filter(n => n.date).map(n => n.date), ['2024-02-29']);
  const none = await scan({ ...c, dateFields: [], filename: 'none' });
  assert.equal(none.dated, 0);
  const time = new Date('2026-04-01T03:00:00Z');
  await utimes(join(c.vault, '2024.md'), time, time);
  const modified = (await scan({ ...c, mtime: true })).notes.find(n => n.path === '2024.md');
  assert.equal(modified?.date, '2026-03-31');
  assert.equal(modified?.dateSource, 'mtime');
});

test('preview is bounded, no raw parser errors, selected files are complete and stale selections fail', async t => {
  const text = 'x'.repeat(65535) + '中 2026-04-01';
  const c = await fixture(t, { 'big.md': text, 'bad.md': '---\ndate: [SECRET_BODY\n---\n', 'binary.md': '\0x' });
  const r = await scan({ ...c, contentDate: true });
  assert.doesNotMatch(JSON.stringify(r), /SECRET_BODY/);
  assert.ok(r.warnings.some(w => w.includes('binary.md')));
  const big = r.notes.find(n => n.path === 'big.md')!;
  assert.equal(big.date, null);
  await rm(join(c.vault, 'bad.md'));
  assert.deepEqual((await loadSources(c, [big])).map(s => s.text), [text]);
  await writeFile(join(c.vault, 'big.md'), 'changed');
  await assert.rejects(loadSources(c, [big]), /重新扫描/);
  await assert.rejects(loadSources(c, [{ ...big, path: '../outside.md' }]), /越界/);
  await assert.rejects(loadSources(c, [{ ...big, path: join(c.vault, 'big.md') }]), /越界/);
});

test('per-vault indexes: metadata only, previews do not advance diffs, clear and rebuild', async t => {
  const a = await fixture(t, { 'a.md': 'ORIGINAL_PRIVATE', 'b.md': 'keep' });
  const b = await fixture(t, { 'a.md': 'other' });
  assert.deepEqual((await scan(a, true)).changes, { added: 2, changed: 0, removed: 0 });
  const index = join(cacheDir, (await readdir(cacheDir))[0]);
  assert.doesNotMatch(await readFile(index, 'utf8'), /ORIGINAL_PRIVATE/);
  await scan(b, true);
  await writeFile(join(a.vault, 'a.md'), 'modified');
  await rename(join(a.vault, 'b.md'), join(a.vault, 'c.md'));
  const diff = { added: 1, changed: 1, removed: 1 };
  assert.deepEqual((await scan(a)).changes, diff);
  assert.deepEqual((await scan(a, true)).changes, diff);
  assert.deepEqual((await scan(a)).changes, { added: 0, changed: 0, removed: 0 });
  await writeFile(index, '{"notes":42}');
  const rebuilt = await scan(a, true);
  assert.equal(rebuilt.changes.added, 2);
  assert.ok(rebuilt.warnings.some(w => w.includes('索引')));
  await clearIndex(a);
  await clearIndex(a);
  assert.equal((await scan(a)).changes.added, 2);
  assert.equal((await scan(b)).changes.added, 0);
});

test('canonical root and parent suggestion; links skipped and substituted parent rejected', { skip: process.platform === 'win32' }, async t => {
  const c = await fixture(t, { 'Journal/day.md': 'original' });
  await mkdir(join(c.vault, 'Journal', '2026'));
  const alias = join(home, 'alias');
  await symlink(c.vault, alias);
  assert.equal(await root(alias), await realpath(c.vault));
  await assert.rejects(root(join(c.vault, 'Journal/day.md')), /目录/);
  const cwd = process.cwd();
  try {
    process.chdir(join(c.vault, 'Journal'));
    assert.equal(await suggestVault(), await realpath(c.vault));
  } finally { process.chdir(cwd); }
  await symlink(home, join(c.vault, 'loop'));
  await symlink('Journal/day.md', join(c.vault, 'alias.md'));
  const { notes } = await scan(c);
  assert.deepEqual(notes.map(n => n.path), ['Journal/day.md']);
  const moved = join(home, 'moved');
  await rename(join(c.vault, 'Journal'), moved);
  await symlink(moved, join(c.vault, 'Journal'));
  await assert.rejects(loadSources(c, notes), /符号链接/);
});
