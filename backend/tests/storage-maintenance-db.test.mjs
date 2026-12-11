import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { runMeasurementRetention } from '../measurement-retention.js';

const configured = process.env.RUN_RETENTION_DB_TEST === 'true'
  || (process.env.NODE_ENV === 'test' && Boolean(process.env.PGDATABASE));

test('history captures real transitions, retention preserves tenant baselines and telemetry keeps all event types', { skip: !configured }, async () => {
  const pool = new pg.Pool({ max: 1 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Exercise all migrations in an isolated, rolled-back schema, including in CI.
    await client.query(`CREATE SCHEMA maintenance_test_${process.pid}`);
    await client.query(`SET LOCAL search_path TO maintenance_test_${process.pid}`);
    const directory = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(directory)).filter(f => /^\d{4}_.*\.sql$/.test(f)).sort()) {
      try { await client.query(await readFile(new URL(file, directory), 'utf8')); }
      catch (error) { throw new Error(`${file}: ${error.message}`, { cause: error }); }
    }
    await client.query(`INSERT INTO organizations(id,name) VALUES('maintenance-a','A'),('maintenance-b','B');
      INSERT INTO areas(id,organization_id,name) VALUES('area-a','maintenance-a','A');
      INSERT INTO sections(id,organization_id,area_id,name,crop_profile) VALUES('section-a','maintenance-a','area-a','A','default');
      INSERT INTO nodes(dev_eui,organization_id,area_id,section_id,name) VALUES('0000000000000001','maintenance-a','area-a','section-a','Test');
      INSERT INTO alert_workflows(organization_id,alert_id,status,context) VALUES('maintenance-a','alert','open','{"tone":"warning","direction":"high","targetHigh":25,"currentValue":26}');
      INSERT INTO crop_risk_episodes(organization_id,risk_id,section_id,metric_id,risk_kind) VALUES('maintenance-a','risk','section-a','airTemp','high');`);
    const count = async entity => Number((await client.query('SELECT count(*) FROM diagnostic_metadata_history WHERE entity=$1', [entity])).rows[0].count);
    const initial = await count('alert_workflows');
    await client.query(`UPDATE alert_workflows SET updated_at=now(),last_detected_at=now(),context=context||'{"currentValue":27,"timestamp":"new","detail":"Current 27"}' WHERE alert_id='alert'`);
    assert.equal(await count('alert_workflows'), initial);
    await client.query(`UPDATE alert_workflows SET context=context||'{"tone":"critical"}' WHERE alert_id='alert';
      UPDATE alert_workflows SET context=context||'{"targetHigh":24}' WHERE alert_id='alert';
      UPDATE alert_workflows SET status='acknowledged' WHERE alert_id='alert';`);
    assert.equal(await count('alert_workflows'), initial + 3);
    const riskCount = await count('crop_risk_episodes');
    await client.query(`UPDATE crop_risk_episodes SET last_detected_at=now(),current_deviation=5,previous_deviation=4 WHERE risk_id='risk'`);
    assert.equal(await count('crop_risk_episodes'), riskCount);
    await client.query(`UPDATE crop_risk_episodes SET active=false,resolved_at=now() WHERE risk_id='risk'`);
    assert.equal(await count('crop_risk_episodes'), riskCount + 1);
    const nodeCount = await count('nodes');
    await client.query(`UPDATE nodes SET last_received_at=now(),last_battery_percent=55 WHERE dev_eui='0000000000000001'`);
    assert.equal(await count('nodes'), nodeCount);
    await client.query(`UPDATE nodes SET name='Renamed' WHERE dev_eui='0000000000000001'`);
    assert.equal(await count('nodes'), nodeCount + 1);

    for (const [organization, age] of [['maintenance-a', 500], ['maintenance-a', 400], ['maintenance-a', 10], ['maintenance-b', 500]]) {
      await client.query(`INSERT INTO diagnostic_metadata_history(organization_id,entity,entity_id,recorded_at,operation,snapshot)
        VALUES($1,'fixture','same-id',now()-($2*interval '1 day'),'UPDATE','{}')`, [organization, age]);
    }
    const cleanup = await runMeasurementRetention({ connect: async () => ({ query: client.query.bind(client), release() {} }) }, { batchSize: 2 });
    assert.equal(cleanup.historyDeleted, 1);
    const retained = await client.query(`SELECT organization_id,count(*)::int AS count FROM diagnostic_metadata_history WHERE entity='fixture' GROUP BY organization_id ORDER BY organization_id`);
    assert.deepEqual(retained.rows, [{ organization_id: 'maintenance-a', count: 2 }, { organization_id: 'maintenance-b', count: 1 }]);

    const start = new Date(Date.now() - 3600000);
    await client.query(`
      INSERT INTO areas(id,organization_id,name) VALUES('area-reassigned','maintenance-a','Reassigned');
      INSERT INTO sections(id,organization_id,area_id,name,crop_profile)
      VALUES('section-reassigned','maintenance-a','area-reassigned','Reassigned','default');
    `);
    const nodeId = '0000000000000001';
    const rows = [
      [0, 'normal', false, 60], [1, 'normal', false, 60], [10, 'fast', true, 600],
      [11, 'fast', true, 60], [12, 'normal', false, 60], [20, 'fast', true, 60],
      [40, 'eco', false, 60], [43, 'eco', false, 60], [47, 'eco', false, 'invalid'],
      [55, 'eco', false, 60], [71, 'eco', true, 60]
    ];
    for (const [minute, profile, failed, interval] of rows) {
      if (minute === 20 || minute === 40) {
        const [area, section] = minute === 20
          ? ['area-reassigned', 'section-reassigned'] : ['area-a', 'section-a'];
        await client.query('UPDATE nodes SET area_id=$2, section_id=$3 WHERE dev_eui=$1', [nodeId, area, section]);
      }
      await client.query(`INSERT INTO measurements(time,received_at,dev_eui,profile,raw_object) VALUES($1,$1,$2,$3,$4)`,
        [new Date(+start + minute * 60000), nodeId, profile, { expected_uplink_interval_s: interval, error_flags: { last_tx_failed: failed } }]);
    }
    const api = await readFile(new URL('../api.js', import.meta.url), 'utf8');
    const scopeFilter = api.slice(api.indexOf('const HISTORY_SECTION_FILTER =')).split('`')[1];
    const rawSql = api.slice(api.indexOf('async function getTelemetryEvents')).split('`')[1];
    const sql = rawSql.replaceAll('${HISTORY_SECTION_FILTER}', scopeFilter);
    async function eventsFor(section, legacyNodes) {
      const { rows: contexts } = await client.query(
        'SELECT id FROM diagnostic_contexts WHERE organization_id=$1 AND section_id=$2',
        ['maintenance-a', section]
      );
      return (await client.query(sql, [[nodeId], start, new Date(+start + 80 * 60000),
        contexts.map(context => context.id), legacyNodes])).rows;
    }
    const events = await eventsFor('section-a', [nodeId]);
    assert.deepEqual(events.map(event => [(+event.occurred_at - +start) / 60000, event.type]), [
      [10, 'reporting_mode_changed'], [10, 'delivery_gap'], [10, 'transmission_failed'],
      [12, 'reporting_mode_changed'], [47, 'delivery_gap'], [71, 'delivery_gap'], [71, 'transmission_failed']
    ]);
    assert.deepEqual(events.filter(event => event.duration_minutes !== null).map(event => event.duration_minutes), [9, 4, 16]);
    assert.equal(events[0].from_profile, 'normal');
    assert.equal(events[0].to_profile, 'fast');
    const otherEvents = await eventsFor('section-reassigned', []);
    assert.deepEqual(otherEvents.map(event => [(+event.occurred_at - +start) / 60000, event.type]),
      [[20, 'transmission_failed']]);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    await pool.end();
  }
});
