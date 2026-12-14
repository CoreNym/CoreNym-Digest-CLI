import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { initialize } from '../src/guide.ts';
import { terminal } from '../src/ui.ts';

async function isolate(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'digest-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  const env = {...process.env,XDG_CONFIG_HOME:join(home,'conf'),XDG_CACHE_HOME:join(home,'cache'),NO_COLOR:'1'};
  const vault = join(home,'A 知识库');
  await mkdir(vault);
  function cli(...args: string[]) {
    return spawnSync(process.execPath,['src/cli.ts',...args],{env,encoding:'utf8',timeout:10000});
  }
  function json(...args: string[]) {
    const r = cli(...args,'--json');
    assert.equal(r.status,0,r.stderr+r.stdout);
    return JSON.parse(r.stdout);
  }
  return {home,vault,cli,json};
}

test('non-interactive help, no implicit initialization, date filtering, no write even with --yes',async t => {
  const {home,vault,cli,json} = await isolate(t);
  const help = cli();
  assert.equal(help.status,0);
  assert.match(help.stdout,/--dry-run/);
  assert.doesNotMatch(help.stdout,/\x1b/);
  await writeFile(join(vault,'2026-12-14.md'),'# 标题\n- [ ] 待处理');
  await writeFile(join(vault,'2026-12-15.md'),'# OUT_OF_SCOPE');
  const result = json('day','2026-12-14','--vault',vault,'--output',join(home,'new.md'),'--yes');
  assert.match(result.markdown,/2026-12-14.md/);
  assert.doesNotMatch(JSON.stringify(result),/OUT_OF_SCOPE|2026-12-15/);
  const empty = json('month','2026-11','--vault',vault,'--save');
  assert.deepEqual(empty.sources,[]);
  assert.match(empty.message,/没有符合/);
  assert.deepEqual(await readdir(home),['A 知识库']);
  assert.deepEqual((await readdir(vault)).sort(),['2026-12-14.md','2026-12-15.md']);
});

test('explicit vault persists; preview and --yes never authorize an AI request or leak raw text',async t => {
  const {vault,json,cli} = await isolate(t);
  await writeFile(join(vault,'2026-12-14.md'),'# NOT_FOR_PREVIEW');
  json('vault','select',vault);
  assert.equal((await readFile(join(json('config','show').vault,'2026-12-14.md'),'utf8')),'# NOT_FOR_PREVIEW');
  const args = ['week','2026-W51','--provider','api'];
  const plan = json(...args,'--dry-run','--send','--save');
  assert.equal(plan.requests,1);
  assert.equal(plan.sources[0].date,'2026-12-14');
  assert.doesNotMatch(JSON.stringify(plan),/NOT_FOR_PREVIEW/);
  const denied = cli(...args,'--yes','--json');
  assert.equal(denied.status,1);
  assert.match(JSON.parse(denied.stdout).error,/--send/);
  assert.deepEqual(await readdir(vault),['2026-12-14.md']);
});

test('invalid settings do not replace a working configuration; temporary options stay temporary', async t => {
  const {vault,cli,json} = await isolate(t);
  await writeFile(join(vault,'2026-02-14.md'),'# review');
  json('vault','select',vault);
  json('config','set','--theme','mono','--output-dir','Reviews','--week-start','7');
  const failed = cli('config','set','--timezone','Invalid/Name','--week-start','8','--output-dir','../outside','--json');
  assert.equal(failed.status,1);
  assert.match(JSON.parse(failed.stdout).error,/timezone/);
  const plan = json('day','2026-02-14','--theme','pink','--dry-run','--save');
  assert.equal(plan.output,join(plan.vault,'Reviews','2026-02-14-总结.md'));
  const c = json('config','show');
  assert.equal(c.weekStart,7);
  assert.equal(c.theme,'mono');
  assert.deepEqual(await readdir(vault),['2026-02-14.md']);
});

test('template initialization is opt-in, rolls back collisions and never inserts real notes',async t => {
  const {vault} = await isolate(t);
  const ui = {...terminal(true,'mono'),log:()=>{},confirm:async()=>false};
  await initialize(vault,ui);
  assert.deepEqual(await readdir(vault),[]);
  ui.confirm = async()=>true;
  const file = join(vault,'README.md');
  await writeFile(file,'keep');
  await assert.rejects(initialize(vault,ui),/同名/);
  assert.equal(await readFile(file,'utf8'),'keep');
  assert.deepEqual(await readdir(vault),['README.md']);
  const newRoot = join(vault,'新目录');
  await initialize(newRoot,ui);
  assert.deepEqual((await readdir(newRoot,{recursive:true})).filter(s=>s.endsWith('.md')),['README.md']);
});
