import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { hashUserPassword } from '../auth-users.js';
import { DEFAULT_CROP_PROFILE_METRICS } from '../crop-profile-defaults.js';
import { closePool, pool } from '../db.js';
import { runMigrations } from '../migrate.js';

const address = '127.0.0.1';
const port = Number(process.env.BENCHMARK_API_PORT || 4467);
const base = `http://${address}:${port}`;
const database = process.env.PGDATABASE || '';
assert.equal(process.env.PGHOST, address, 'Use an isolated PostgreSQL server on loopback');
assert.match(database, /^neurocrop_benchmark_[a-z0-9_]+$/, 'Use a fresh, disposable neurocrop_benchmark_* database');
assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535, 'Invalid benchmark API port');

let end = new Date(Math.floor(Date.now() / 300_000) * 300_000 - 300_000);
const day = 86_400_000;
const password = randomBytes(24).toString('base64url');
const farms = Array.from({ length: 4 }, (_, i) => ({
  id: `bench-farm-${i}`,
  email: `bench-farm-${i}@neurocrop.test`,
  rooms: [0, 1].map(j => ({ area: `bench-area-${i}-${j}`, section: `bench-section-${i}-${j}` }))
}));
const requests = [
  { name: 'dashboard', url: () => '/dashboard' },
  { name: 'readings', url: (room) => `/readings/latest?sectionId=${room.section}` },
  { name: 'trends-7d', url: (room) => '/history?' + historyQuery(room, 7, 60) },
  { name: 'trends-30d', url: (room) => '/history?' + historyQuery(room, 30, 240) },
  { name: 'analytics-30d', url: (room) => '/analytics/section?' + historyQuery(room, 30, 240) },
  { name: 'csv-24h', url: (room) => '/exports/measurements.csv?' + new URLSearchParams({
    sectionId: room.section, metrics: 'airTemp,humidity,soilEc', resolution: '5',
    from: new Date(end.getTime() - day).toISOString(), to: end.toISOString(), layout: 'table'
  }) }
];

function historyQuery(room, days, stepMinutes) {
  return new URLSearchParams({
    sectionId: room.section, metric: 'airTemp', stepMinutes, includeMaximum: 'true',
    from: new Date(end.getTime() - days * day).toISOString(), to: end.toISOString()
  });
}

async function seed() {
  const { rows: [existing] } = await pool.query("SELECT to_regclass('public.organizations') AS existing");
  assert.equal(existing.existing, null, 'Benchmark database must be empty');
  await runMigrations();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    const passwordHash = hashUserPassword(password);
    for (const [farmIndex, farm] of farms.entries()) {
      await client.query('INSERT INTO organizations (id, name) VALUES ($1, $1)', [farm.id]);
      await client.query(
        'INSERT INTO users (id, email, display_name, password_hash) VALUES ($1, $2, $1, $3)',
        [farm.id, farm.email, passwordHash]
      );
      await client.query("INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $1, 'owner')", [farm.id]);
      await client.query(
        `INSERT INTO crop_profiles (organization_id, id, name, hero_name, metrics) VALUES ($1, 'bench', 'Bench', 'Bench', $2)`,
        [farm.id, JSON.stringify(DEFAULT_CROP_PROFILE_METRICS)]
      );
      for (const [index, room] of farm.rooms.entries()) {
        await client.query('INSERT INTO areas (id, organization_id, name) VALUES ($1, $2, $1)', [room.area, farm.id]);
        await client.query(
          "INSERT INTO sections (id, organization_id, area_id, name, crop_profile) VALUES ($1, $2, $3, $1, 'bench')",
          [room.section, farm.id, room.area]
        );
        await client.query(
          `INSERT INTO nodes (dev_eui, organization_id, area_id, section_id, name, last_seen, last_received_at, last_sensor_presence)
           SELECT 'b' || lpad(to_hex(device), 15, '0'), $2, $3, $4, 'Node ' || device, $5, $5, '{"sht45":true,"soil_ec_probe":true}'
           FROM generate_series($1::int, $1::int + 11) AS device`,
          [farmIndex * 24 + index * 12 + 1, farm.id, room.area, room.section, end]
        );
      }
    }

    // Capture one authentic context per sensor and assignment. Populate the
    // remaining historical packets in bulk, then build the canonical rollups.
    await client.query('ALTER TABLE measurements DISABLE TRIGGER measurements_update_rollups');
    await client.query('ALTER TABLE measurements DISABLE TRIGGER diagnostic_enqueue');
    const insertBatch = (first, last, reuseContext) => client.query(
      `INSERT INTO measurements (
           time, received_at, dev_eui, temperature, humidity, soil_ec, battery_percent, profile, raw_object, diagnostic_context_id
         )
       SELECT stamp, stamp, n.dev_eui, 21 + (slot % 19) * 0.1, 58 + (slot % 11),
              2 + (slot % 9) * 0.1, 75, 'normal',
              '{"expected_uplink_interval_s":300,"sensors":{"sht45":{"present":true,"fresh":true},"soil_ec_probe":{"present":true,"fresh":true}}}',
              ${reuseContext ? 'context_sample.diagnostic_context_id' : 'NULL'}
       FROM nodes n
       ${reuseContext ? `JOIN measurements context_sample ON context_sample.dev_eui=n.dev_eui
         AND context_sample.time=$3::timestamptz - ($2::int + 1) * interval '5 minutes'
         AND context_sample.diagnostic_context_id IS NOT NULL` : ''}
       CROSS JOIN generate_series($1::int, $2::int) AS slot
       CROSS JOIN LATERAL (SELECT $3::timestamptz - slot * interval '5 minutes' AS stamp) AS observed
       WHERE n.organization_id=ANY($4::text[])
       ORDER BY stamp, n.dev_eui`,
      [first, last, end, farms.map(farm => farm.id)]
    );
    async function batch(first, last) {
      const sample = await insertBatch(last, last, false);
      assert.equal(sample.rowCount, 96);
      await client.query('ALTER TABLE measurements DISABLE TRIGGER measurement_diagnostic_context');
      const observations = await insertBatch(first, last - 1, true);
      await client.query('ALTER TABLE measurements ENABLE TRIGGER measurement_diagnostic_context');
      return sample.rowCount + observations.rowCount;
    }

    let total = await batch(4320, 8639);
    for (const [i, farm] of farms.entries()) {
      const device = 'b' + (i * 24 + 1).toString(16).padStart(15, '0');
      await client.query('UPDATE nodes SET area_id=$2, section_id=$3 WHERE dev_eui=$1',
        [device, farm.rooms[1].area, farm.rooms[1].section]);
    }
    total += await batch(0, 4319);
    assert.equal(total, 829440);
    const migration = await readFile(new URL('../migrations/0021_measurement_rollups.sql', import.meta.url), 'utf8');
    const statementStart = migration.indexOf('INSERT INTO measurement_rollups (');
    const statementEnd = migration.indexOf('CREATE OR REPLACE FUNCTION update_measurement_rollups()', statementStart);
    assert.ok(statementStart >= 0 && statementEnd > statementStart, 'The rollup migration no longer contains its historical backfill');
    const summarized = await client.query(migration.slice(statementStart, statementEnd));
    assert.ok(summarized.rowCount > 300000);
    await client.query('ALTER TABLE measurements ENABLE TRIGGER measurements_update_rollups');
    await client.query('ALTER TABLE measurements ENABLE TRIGGER diagnostic_enqueue');
    await client.query('COMMIT');
    await client.query('ANALYZE measurements; ANALYZE measurement_rollups; ANALYZE diagnostic_contexts; ANALYZE nodes');
    return total;
  } finally {
    client.release();
  }
}

async function reuseData() {
  const identities = farms.map(farm => farm.id);
  const emails = farms.map(farm => farm.email);
  const { rows: [fixture] } = await pool.query(
    `SELECT COUNT(*)::int AS observations, MAX(m.time) AS measured_end
     FROM measurements m JOIN nodes n USING (dev_eui)
     WHERE n.organization_id=ANY($1::text[]) AND m.diagnostic_context_id IS NOT NULL`,
    [identities]
  );
  assert.equal(fixture.observations, 829440, 'The database does not have a complete benchmark fixture');
  const users = await pool.query('SELECT id FROM users WHERE id=ANY($1::text[]) AND email=ANY($2::text[])', [identities, emails]);
  assert.equal(users.rowCount, farms.length, 'The benchmark accounts are missing');
  end = fixture.measured_end;
  await pool.query('UPDATE users SET password_hash=$3 WHERE id=ANY($1::text[]) AND email=ANY($2::text[])',
    [identities, emails, hashUserPassword(password)]);
  return fixture.observations;
}

async function waitForApi(api) {
  for (let attempt = 0; attempt < 60 && api.exitCode === null; attempt++) {
    try {
      if ((await fetch(base + '/health', { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch { /* Wait for the loopback API to start. */ }
    await delay(250);
  }
  throw new Error('Benchmark API did not start');
}

async function signIn(farm) {
  const response = await fetch(base + '/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: farm.email, password }), signal: AbortSignal.timeout(5000)
  });
  assert.equal(response.status, 200);
  const cookie = (response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')])
    .find(value => value?.startsWith('neurocrop_session='))?.split(';', 1)[0];
  assert.ok(cookie);
  await response.arrayBuffer();
  return { ...farm, cookie };
}

function summarize(samples) {
  const sorted = samples.map(sample => sample.ms).sort((a, b) => a - b);
  const percentile = fraction => sorted.length ? Math.round(sorted[Math.ceil(sorted.length * fraction) - 1]) : null;
  const statuses = {};
  for (const { status } of samples) statuses[status] = (statuses[status] || 0) + 1;
  return { count: samples.length, p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99), statuses };
}

async function runPhase(sessions, concurrency, seconds) {
  const samples = [];
  const started = performance.now();
  const deadline = started + 1000 * seconds;
  let index = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (performance.now() < deadline) {
      const sequence = index++;
      const route = requests[sequence % requests.length];
      const farm = sessions[Math.floor(sequence / requests.length) % sessions.length];
      const room = farm.rooms[Math.floor(sequence / (requests.length * sessions.length)) % farm.rooms.length];
      const begin = performance.now();
      let status;
      try {
        const response = await fetch(base + route.url(room), {
          headers: { Cookie: farm.cookie }, signal: AbortSignal.timeout(20000)
        });
        await response.arrayBuffer();
        status = response.status;
      } catch (error) {
        status = error.name;
      }
      samples.push({ route: route.name, ms: performance.now() - begin, status });
    }
  }));
  const elapsed = (performance.now() - started) / 1000;
  return {
    concurrency,
    elapsedSeconds: Number(elapsed.toFixed(2)),
    requestsPerSecond: Number((samples.length / elapsed).toFixed(2)),
    ...summarize(samples),
    endpoints: Object.fromEntries(requests.map(route => [
      route.name, summarize(samples.filter(sample => sample.route === route.name))
    ]))
  };
}

let api;
try {
  const observations = await (process.argv.includes('--reuse-fixture') ? reuseData() : seed());
  console.log(JSON.stringify({ observations, farms: farms.length, nodes: 96, days: 30, visibleLogicalCpus: cpus().length }));
  api = spawn(process.execPath, ['--import', './tests/api-test-loopback.mjs', 'api.js'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, NODE_ENV: 'test', API_PORT: String(port), SESSION_COOKIE_SECURE: 'false' },
    stdio: ['ignore', 'ignore', 'inherit']
  });
  await waitForApi(api);
  const sessions = await Promise.all(farms.map(signIn));
  for (const route of requests) {
    const response = await fetch(base + route.url(sessions[0].rooms[0]), {
      headers: { Cookie: sessions[0].cookie }, signal: AbortSignal.timeout(20000)
    });
    const data = await response.text();
    assert.equal(response.status, 200, `${route.name} failed preflight: ${data.slice(0, 250)}`);
    assert.ok(data.length > 200, `${route.name} returned no representative data`);
  }
  for (const concurrency of [1, 4, 12, 24]) {
    const result = await runPhase(sessions, concurrency, 12);
    console.log(JSON.stringify(result));
    await delay(750);
  }
} finally {
  if (api && api.exitCode === null) {
    const exited = once(api, 'exit');
    api.kill();
    await exited;
  }
  await closePool();
}
