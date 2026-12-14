import test from 'node:test';
import assert from 'node:assert/strict';
import { defaults } from '../src/config.ts';
import { period } from '../src/period.ts';

const c = { ...defaults(), timezone: 'America/Los_Angeles' };
const now = Date.parse('2027-01-01T05:00:00Z');

test('local day, current periods and week rollover follow the chosen timezone', () => {
  assert.equal(period(c, 'today', undefined, now).start, '2026-12-31');
  assert.equal(period({ ...c, timezone: 'Asia/Shanghai' }, 'today', undefined, now).end, '2027-01-01');
  assert.equal(period(c, 'month', undefined, now).start, '2026-12-01');
  assert.equal(period(c, 'year', undefined, now).end, '2026-12-31');
  assert.deepEqual(period(c, 'week', undefined, now), {kind:'week', label:'2026-W53', start:'2026-12-28', end:'2027-01-03'});
  assert.equal(period({ ...c, weekStart: 7 }, 'week', undefined, now).start, '2026-12-27');
});

test('ISO weeks, exact start date, leap day, short months and invalid inputs', () => {
  assert.equal(period({...c,weekStart:7}, 'week', '2026-W01').start, '2025-12-29');
  assert.equal(period(c, 'week', '2026-03-08').end, '2026-03-14');
  assert.equal(period(c, 'day', '2024-02-29').end, '2024-02-29');
  assert.equal(period(c, 'month', '2024-02').end, '2024-02-29');
  assert.equal(period(c, 'year', '2025').start, '2025-01-01');
  for (const [type, value] of [['week','2025-W53'], ['day','2026-02-29'], ['month','2026-13'], ['year','26']] as const) {
    assert.throws(() => period(c, type, value), /日期无效/);
  }
});
