import assert from 'node:assert/strict';
import test from 'node:test';
import { fiveMinuteExportRows, groupOriginalReadings, originalExportRows } from '../measurement-export-intervals.js';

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

test('original readings keep one time column per node and align only by record number', () => {
  const groups = groupOriginalReadings([
    { dev_eui: 'A', time: '19:35:24.803', temperature: 19.78, humidity: 36.35 },
    { dev_eui: 'b', time: '19:37:24.998', temperature: 0, humidity: null },
    { dev_eui: 'b', time: '19:37:24.998', temperature: null, humidity: 37.02 },
    { dev_eui: 'a', time: '19:40:31.400', temperature: 19.76, humidity: 36.62 },
  ], ['a', 'b', 'missing']);
  const time = value => value;
  const temperature = { value: row => row.temperature };
  const humidity = { value: row => row.humidity };
  assert.deepEqual([...originalExportRows(groups, [temperature], time)], [
    ['19:35:24.803', 19.78, '19:37:24.998', 0, null, null],
    ['19:40:31.400', 19.76, null, null, null, null],
  ]);
  assert.deepEqual([...originalExportRows(groups, [temperature, humidity], time)], [
    ['19:35:24.803', 19.78, 36.35, '19:37:24.998', 0, null, null, null, null],
    ['19:40:31.400', 19.76, 36.62, '19:37:24.998', null, 37.02, null, null, null],
  ]);
});
