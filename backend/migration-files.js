import { createHash } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const MIGRATION_FILE = /^(\d{4})_([a-z0-9][a-z0-9_-]*)\.sql$/;
const DEFAULT_DIRECTORY = fileURLToPath(new URL('./migrations/', import.meta.url));
// One production image shipped 0046 with a CRLF on its final line.
const PEAK_INDEX_MIGRATION = '0046_measurement_history_peak_indexes.sql';
const PEAK_INDEX_CHECKSUMS = new Set([
  '283c1c12f12c26d11e07021a4addcd9a5e768392625df6de97b3357fe78b5067',
  'e6302b40422ee03b26356a3bcde9aa40fe64572a62941887458dc9fb64d616f2',
]);

function checksum(sql) {
  return createHash('sha256').update(sql).digest('hex');
}

export async function loadMigrations(directory = DEFAULT_DIRECTORY) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const migrations = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = MIGRATION_FILE.exec(entry.name);
    if (!match) continue;
    const sql = await fs.readFile(path.join(directory, entry.name), 'utf8');
    if (!sql.trim()) throw new Error(`Migration ${entry.name} is empty`);
    migrations.push({
      version: match[1],
      name: match[2],
      fileName: entry.name,
      sql,
      checksum: checksum(sql)
    });
  }

  migrations.sort((a, b) => a.version.localeCompare(b.version));
  const versions = new Set();
  for (const migration of migrations) {
    if (versions.has(migration.version)) throw new Error(`Duplicate migration version ${migration.version}`);
    versions.add(migration.version);
  }
  return migrations;
}

export function verifyAppliedMigration(migration, applied) {
  if (!applied) return;
  if (migration.fileName === PEAK_INDEX_MIGRATION
    && PEAK_INDEX_CHECKSUMS.has(migration.checksum)
    && PEAK_INDEX_CHECKSUMS.has(applied.checksum)) return;
  if (applied.checksum !== migration.checksum) {
    throw new Error(
      `Migration ${migration.fileName} was modified after it was applied; create a new migration instead`
    );
  }
}
