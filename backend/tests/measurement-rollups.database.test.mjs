import assert from 'node:assert/strict';
import test from 'node:test';
import { pool } from '../db.js';
import { getMeasurementRollupSeries } from '../measurement-rollups.js';

test('partial history buckets use only raw samples inside the inclusive interval', {
  skip: process.env.NEUROCROP_ROLLUPS_DB_TEST !== '1',
}, async () => {
  const client = await pool.connect();
  const originalQuery = pool.query;
  pool.query = client.query.bind(client);
  const at = (time) => new Date('2026-01-01T' + time + 'Z');
  const series = (from, to, step) => getMeasurementRollupSeries(['test-node'], 'airTemp', at(from), at(to), step);
  try {
    await client.query('BEGIN');
    await client.query('CREATE TEMP TABLE measurements (time timestamptz, dev_eui text, raw_object jsonb, temperature float8, lux float8)');
    await client.query('CREATE TEMP TABLE measurement_rollups (bucket_start timestamptz, dev_eui text, bucket_minutes int, temperature_sum float8, temperature_count int, lux_max float8)');
    for (const [time, value] of [['12:01', 80], ['12:59', 20], ['13:00', 24], ['13:30', 26], ['14:01', 30], ['14:07', 80]]) {
      await client.query("INSERT INTO measurements VALUES ($1, 'test-node', '{}', $2, NULL)", [at(time), value]);
    }
    for (const [hour, sum] of [['12:00', 100], ['13:00', 50], ['14:00', 110]]) {
      await client.query("INSERT INTO measurement_rollups VALUES ($1, 'test-node', 60, $2, 2, NULL)", [at(hour), sum]);
    }
    assert.deepEqual(await series('12:58:01', '12:58:02', 60), []);
    assert.deepEqual((await series('12:58', '14:01', 60)).map(p => p.value), [20, 25, 30]);
    assert.deepEqual((await series('12:58', '14:01', 240)).map(p => p.value), [25]);
    assert.deepEqual((await series('12:59', '13:00', 60)).map(p => p.value), [20, 24]);
    const combined = await getMeasurementRollupSeries(
      ['test-node'], 'airTemp', at('12:58'), at('13:59'), 240, { includeHourly: true }
    );
    assert.deepEqual(combined.points.map(point => point.value), [70 / 3]);
    assert.deepEqual(combined.hourly.map(point => point.value), [20, 25]);
  } finally {
    pool.query = originalQuery;
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});
