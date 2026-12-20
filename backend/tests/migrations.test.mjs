import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadMigrations, verifyAppliedMigration } from '../migration-files.js';

async function temporaryMigrations(files) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'neurocrop-migrations-'));
  await Promise.all(Object.entries(files).map(([name, sql]) => fs.writeFile(path.join(directory, name), sql)));
  return directory;
}

test('migration files are loaded in version order and unrelated files are ignored', async (context) => {
  const directory = await temporaryMigrations({
    '0002_second.sql': 'SELECT 2;',
    'README.md': 'not a migration',
    '0001_first.sql': 'SELECT 1;'
  });
  context.after(() => fs.rm(directory, { recursive: true, force: true }));

  const migrations = await loadMigrations(directory);
  assert.deepEqual(migrations.map((item) => item.version), ['0001', '0002']);
  assert.equal(migrations.every((item) => /^[a-f0-9]{64}$/.test(item.checksum)), true);
});

test('duplicate migration versions are rejected', async (context) => {
  const directory = await temporaryMigrations({
    '0001_first.sql': 'SELECT 1;',
    '0001_duplicate.sql': 'SELECT 2;'
  });
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  await assert.rejects(loadMigrations(directory), /Duplicate migration version 0001/);
});

test('an applied migration cannot be edited in place', async (context) => {
  const directory = await temporaryMigrations({ '0001_first.sql': 'SELECT 1;' });
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const [migration] = await loadMigrations(directory);

  assert.doesNotThrow(() => verifyAppliedMigration(migration, { checksum: migration.checksum }));
  assert.throws(
    () => verifyAppliedMigration(migration, { checksum: 'different' }),
    /was modified after it was applied/
  );
});

test('the production line ending for peak indexes preserves the migration checksum guard', async () => {
  const migration = (await loadMigrations()).find((item) => item.version === '0046');
  const production = { checksum: 'e6302b40422ee03b26356a3bcde9aa40fe64572a62941887458dc9fb64d616f2' };
  assert.doesNotThrow(() => verifyAppliedMigration(migration, production));
  assert.throws(() => verifyAppliedMigration({ ...migration, checksum: 'different' }, production), /modified after it was applied/);
});

test('DevEUI changes cascade to node history and sensor configuration', async () => {
  const sql = await fs.readFile(new URL('../migrations/0003_node_deveui_update.sql', import.meta.url), 'utf8');
  assert.match(sql, /FOREIGN KEY \(dev_eui\) REFERENCES nodes\(dev_eui\) ON UPDATE CASCADE/);
  assert.match(sql, /FOREIGN KEY \(node_dev_eui\) REFERENCES nodes\(dev_eui\) ON UPDATE CASCADE ON DELETE CASCADE/);
});

test('completed actions can persist structured execution details', async () => {
  const sql = await fs.readFile(new URL('../migrations/0005_action_execution_details.sql', import.meta.url), 'utf8');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS execution_details JSONB/);
  assert.match(sql, /jsonb_typeof\(execution_details\) = 'object'/);
});

test('data integrity migration enforces tenant scope and atomic measurement deduplication', async () => {
  const sql = await fs.readFile(new URL('../migrations/0010_data_integrity.sql', import.meta.url), 'utf8');
  assert.match(sql, /sections_area_tenant_fkey/);
  assert.match(sql, /sections_crop_profile_tenant_fkey/);
  assert.match(sql, /nodes_section_area_tenant_fkey/);
  assert.match(sql, /node_sensor_configs_node_tenant_fkey/);
  assert.match(sql, /action_feedback_section_tenant_fkey/);
  assert.match(sql, /GENERATED ALWAYS AS IDENTITY/);
  assert.match(sql, /UNIQUE \(dev_eui, time\)/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION set_row_updated_at/);
});

test('unsupported air pressure cleanup removes only synthetic readings and profile metadata', async () => {
  const sql = await fs.readFile(new URL('../migrations/0011_remove_unsupported_air_pressure.sql', import.meta.url), 'utf8');
  assert.match(sql, /raw_object->>'demo' = 'true'/);
  assert.match(sql, /air_pressure = NULL/);
  assert.match(sql, /last_sensor_presence - 'pressure_sensor'/);
  assert.match(sql, /metrics - 'airPressure'/);
});

test('measurement storage migration prunes demo history and duplicate indexes', async () => {
  const sql = await fs.readFile(new URL('../migrations/0012_measurement_storage.sql', import.meta.url), 'utf8');
  assert.match(sql, /DROP INDEX IF EXISTS idx_measurements_deveui_time/);
  assert.match(sql, /DROP INDEX IF EXISTS idx_measurements_deveui_received_at/);
  assert.match(sql, /raw_object->>'demo' = 'true'/);
  assert.match(sql, /INTERVAL '7 days'/);
  assert.match(sql, /jsonb_strip_nulls\(jsonb_build_object/);
});

test('measurement rollups backfill history and stay synchronized by trigger', async () => {
  const sql = await fs.readFile(new URL('../migrations/0021_measurement_rollups.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS measurement_rollups/);
  assert.match(sql, /bucket_minutes IN \(10, 60\)/);
  assert.match(sql, /PRIMARY KEY \(bucket_minutes, dev_eui, bucket_start\)/);
  assert.match(sql, /ON UPDATE CASCADE ON DELETE CASCADE/);
  assert.match(sql, /LOCK TABLE measurements IN SHARE ROW EXCLUSIVE MODE/);
  assert.match(sql, /INSERT INTO measurement_rollups[\s\S]*FROM measurements measurement/);
  assert.match(sql, /CREATE TRIGGER measurements_update_rollups/);
  assert.match(sql, /AFTER INSERT ON measurements/);
  assert.match(sql, /ON CONFLICT \(bucket_minutes, dev_eui, bucket_start\) DO UPDATE SET/);
});

test('password reset migration stores only hashed, expiring, single-use tokens', async () => {
  const sql = await fs.readFile(new URL('../migrations/0024_password_reset_tokens.sql', import.meta.url), 'utf8');
  assert.match(sql, /token_hash\s+TEXT NOT NULL UNIQUE/);
  assert.match(sql, /expires_at\s+TIMESTAMPTZ NOT NULL/);
  assert.match(sql, /used_at\s+TIMESTAMPTZ/);
  assert.match(sql, /REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.doesNotMatch(sql, /\btoken\s+TEXT/);
});

test('every organization is backfilled and protected with a default crop profile', async () => {
  const sql = await fs.readFile(
    new URL('../migrations/0026_default_crop_profile_invariant.sql', import.meta.url),
    'utf8'
  );
  assert.match(sql, /CREATE OR REPLACE FUNCTION ensure_organization_default_crop_profile/);
  assert.match(sql, /CREATE TRIGGER organizations_ensure_default_crop_profile/);
  assert.match(sql, /AFTER INSERT ON organizations/);
  assert.match(sql, /INSERT INTO crop_profiles[\s\S]*FROM organizations organization/);
  assert.match(sql, /ON CONFLICT \(organization_id, id\) DO NOTHING/);
});

test('empty crop profiles are repaired with complete starter metrics', async () => {
  const sql = await fs.readFile(
    new URL('../migrations/0028_crop_profile_starter_metrics.sql', import.meta.url),
    'utf8'
  );
  assert.match(sql, /CREATE OR REPLACE FUNCTION starter_crop_profile_metrics/);
  assert.match(sql, /WHERE metrics IS NULL[\s\S]*metrics = '\{\}'::jsonb/);
  assert.match(sql, /"airTemp"/);
  assert.match(sql, /"soilEc"/);
  assert.match(sql, /requires_review = true/);
  assert.match(sql, /ensure_organization_default_crop_profile/);
});

test('web push subscriptions and alert deliveries remain tenant and user scoped', async () => {
  const sql = await fs.readFile(new URL('../migrations/0027_web_push.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS push_subscriptions/);
  assert.match(sql, /organization_id TEXT NOT NULL REFERENCES organizations\(id\) ON DELETE CASCADE/);
  assert.match(sql, /user_id\s+TEXT NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /endpoint\s+TEXT NOT NULL UNIQUE/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS push_deliveries/);
  assert.match(sql, /PRIMARY KEY \(organization_id, alert_id, subscription_id\)/);
});

test('email alert escalation keeps per-user warning delay and per-tone delivery identity', async () => {
  const sql = await fs.readFile(new URL('../migrations/0037_alert_email_escalation.sql', import.meta.url), 'utf8');
  assert.match(sql, /warning_after_minutes INTEGER NOT NULL DEFAULT 15/);
  assert.match(sql, /alert_tone TEXT NOT NULL DEFAULT 'warning'/);
  assert.match(sql, /PRIMARY KEY \([\s\S]*organization_id, alert_id, occurrence_started_at, user_id, alert_tone/);
});

test('case-insensitive DevEUI operations have functional indexes', async () => {
  const migration = await fs.readFile(new URL('../migrations/0016_deveui_lookup_indexes.sql', import.meta.url), 'utf8');
  assert.match(migration, /idx_nodes_dev_eui_lower[\s\S]*lower\(dev_eui\)/);
  assert.match(migration, /idx_measurements_dev_eui_lower[\s\S]*lower\(dev_eui\)/);
});

test('latest readings keep an explicitly ordered per-device index', async () => {
  const migration = await fs.readFile(new URL('../migrations/0035_restore_latest_measurements_index.sql', import.meta.url), 'utf8');
  assert.match(migration, /idx_measurements_deveui_time/);
  assert.match(migration, /measurements \(dev_eui, time DESC\)/);
});

test('area metadata migration preserves existing rows with usable defaults', async () => {
  const sql = await fs.readFile(new URL('../migrations/0013_area_metadata.sql', import.meta.url), 'utf8');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'Growing area'/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS location TEXT NOT NULL DEFAULT ''/);
});

test('operational workflow migration keeps alerts and interventions tenant scoped', async () => {
  const sql = await fs.readFile(new URL('../migrations/0014_operational_workflows.sql', import.meta.url), 'utf8');
  assert.match(sql, /PRIMARY KEY \(organization_id, alert_id\)/);
  assert.match(sql, /interventions_section_tenant_fkey/);
  assert.match(sql, /FOREIGN KEY \(organization_id, section_id\)/);
  assert.match(sql, /outcome_status.*successful.*no_change.*made_worse.*not_relevant/s);
});

test('action progress migration persists checks that have started', async () => {
  const sql = await fs.readFile(new URL('../migrations/0015_action_progress.sql', import.meta.url), 'utf8');
  assert.match(sql, /status IN \('in_progress', 'completed', 'deferred', 'failed'\)/);
});

test('action assignments are tenant scoped and keep assignee workflow metadata', async () => {
  const sql = await fs.readFile(new URL('../migrations/0017_action_assignments.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS action_assignments/);
  assert.match(sql, /action_assignments_section_tenant_fkey/);
  assert.match(sql, /UNIQUE \(organization_id, action_id\)/);
  assert.match(sql, /assigned_to/);
  assert.match(sql, /priority IN \('urgent', 'high', 'normal', 'low'\)/);
  assert.match(sql, /due_at/);
});

test('canonical alert lifecycle migration supports active episodes and automatic recovery', async () => {
  const sql = await fs.readFile(new URL('../migrations/0018_canonical_alert_lifecycle.sql', import.meta.url), 'utf8');
  assert.match(sql, /status IN \('open', 'acknowledged', 'snoozed', 'resolved'\)/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS managed BOOLEAN/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS active BOOLEAN/);
  assert.match(sql, /first_detected_at/);
  assert.match(sql, /last_detected_at/);
  assert.match(sql, /recovered_at/);
  assert.match(sql, /condition_cleared/);
});

test('crop risk episode migration persists duration and trend baselines', async () => {
  const sql = await fs.readFile(new URL('../migrations/0029_crop_risk_episodes.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS crop_risk_episodes/);
  assert.match(sql, /first_detected_at/);
  assert.match(sql, /previous_deviation/);
  assert.match(sql, /ON DELETE CASCADE/);
});
