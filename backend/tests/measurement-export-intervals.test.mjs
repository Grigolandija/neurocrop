import assert from 'node:assert/strict';
import test from 'node:test';
import { fiveMinuteExportRows } from '../measurement-export-intervals.js';

test('fills only short gaps and gives new readings precedence', () => {
  const start = Date.UTC(2026, 11, 11, 16);
  const reading = (minute, dev_eui, temperature, battery) => ({
    time: new Date(start + minute * 60_000), dev_eui, temperature, battery,
  });
  const rows = [...fiveMinuteExportRows([
    reading(0, 'a', 14, 72),
    reading(4, 'b', 15, 60),
    reading(6, 'a', null, 71),
    reading(8, 'a', 0, null),
    reading(11, 'b', 18, null),
  ], new Map([['a', 1], ['b', 2]]), [
    { carry: true, value: row => row.temperature },
    { carry: true, value: row => row.battery },
  ], start, start + 20 * 60_000)];
  assert.deepEqual(rows.map(({ values }) => values.slice(1)), [
    [14, 72, 15, 60],
    [0, 71, 15, 60],
    [0, 71, 18, null],
    [null, null, 18, null],
    [null, null, null, null],
  ]);
});
