import { query } from './db.js';
import { METRIC_DEFINITIONS } from './metric-registry.js';

export const ROLLUP_METRICS = Object.freeze(Object.fromEntries(
  Object.entries(METRIC_DEFINITIONS)
    .filter(([metricId, definition]) => definition.column || metricId === 'vpd')
    .map(([metricId, definition]) => {
      const column = definition.column || metricId;
      return [metricId, [`${column}_sum`, `${column}_count`]];
    })
));

export function measurementRollupResolution(stepMinutes) {
  if (stepMinutes === 10) return 10;
  if (stepMinutes >= 60 && stepMinutes % 60 === 0) return 60;
  return null;
}

export function measurementRollupAverageSql(metric, alias = 'rollup') {
  const columns = ROLLUP_METRICS[metric];
  if (!columns) return null;
  return `${alias}.${columns[0]} / NULLIF(${alias}.${columns[1]}, 0)`;
}

export async function getMeasurementRollupSeries(
  devEuis,
  metric,
  from,
  to,
  stepMinutes,
  options = {}
) {
  const resolution = measurementRollupResolution(stepMinutes);
  const columns = ROLLUP_METRICS[metric];
  if (!resolution || !columns || !devEuis.length) return null;

  const bucketSeconds = stepMinutes * 60;
  const sourceMs = resolution * 60_000;
  // Whole source buckets use rollups. Read the two partial edges from raw packets,
  // including a packet exactly at the inclusive upper bound only once.
  const firstFull = new Date(Math.ceil(from.getTime() / sourceMs) * sourceMs);
  const endFull = new Date(Math.floor(to.getTime() / sourceMs) * sourceMs);
  const definition = METRIC_DEFINITIONS[metric];
  const sensor = metric === 'vpd' ? 'sht45' : definition.sensorKey;
  const available = sensor ? `measurement_sensor_available(raw_object, '${sensor}')` : 'TRUE';
  const rawValue = metric === 'vpd'
    ? `CASE WHEN temperature BETWEEN -80 AND 80 AND humidity BETWEEN 0 AND 100
         THEN 0.6108 * exp(17.27 * temperature::float8 / (temperature + 237.3)) * (1 - humidity::float8 / 100) END`
    : definition.column;
  const nodeValue = metric === 'lux' && options.luxAggregation !== 'average'
    ? 'peak_value'
    : 'average_value';
  const sectionAggregation = metric === 'lux' && options.luxAggregation !== 'average'
    ? `MAX(${nodeValue})`
    : `AVG(${nodeValue})`;

  const { rows } = await query(
    `WITH samples AS (
       SELECT bucket_start AS sample_time, dev_eui, ${columns[0]} AS total,
              ${columns[1]} AS n, lux_max AS peak
       FROM measurement_rollups
       WHERE bucket_minutes=$1 AND dev_eui=ANY($2::text[])
         AND bucket_start >= $5 AND bucket_start < $6
       UNION ALL
       SELECT time, dev_eui, ${rawValue}, 1, lux
       FROM measurements
       WHERE dev_eui=ANY($2::text[]) AND time BETWEEN $3 AND $4
         AND (time < $5 OR time >= $6) AND ${available}
     ), node_values AS (
       SELECT to_timestamp(floor(extract(epoch FROM sample_time) / ${bucketSeconds}) * ${bucketSeconds}) AS observed_at,
              dev_eui, SUM(total) / NULLIF(SUM(n), 0) AS average_value, MAX(peak) AS peak_value
       FROM samples WHERE total IS NOT NULL AND n > 0
       GROUP BY observed_at, dev_eui
     )
     SELECT observed_at, ${sectionAggregation} AS value
     FROM node_values
     WHERE ${nodeValue} IS NOT NULL
     GROUP BY observed_at
     ORDER BY observed_at ASC`,
    [resolution, devEuis, from, to, firstFull, endFull]
  );
  return rows.map((row) => ({ observedAt: row.observed_at, value: Number(row.value) }));
}
