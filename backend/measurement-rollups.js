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

  const includeHourly = options.includeHourly === true && resolution === 60 && stepMinutes > 60;
  const chartSteps = includeHourly ? `(${stepMinutes}), (60)` : `(${stepMinutes})`;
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

  const scope = options.historyScope;
  // Device-wide rollups are safe only for sensors whose captured history and
  // current assignment agree. Read scoped raw packets for all other sensors.
  const rollupDevices = scope ? `rollup_devices AS (
       SELECT n.dev_eui
       FROM nodes n
       WHERE n.organization_id=$7 AND n.section_id=$8 AND n.dev_eui=ANY($2::text[])
         AND NOT EXISTS (
           SELECT 1 FROM diagnostic_contexts dc
           WHERE dc.node_id=n.dev_eui
             AND (dc.organization_id<>$7 OR dc.section_id IS DISTINCT FROM $8)
         )
     ),` : '';
  const rollupFilter = scope ? 'AND dev_eui IN (SELECT dev_eui FROM rollup_devices)' : '';
  const rawScopeFilter = scope
    ? 'AND (diagnostic_context_id=ANY($9::text[]) OR (diagnostic_context_id IS NULL AND dev_eui=ANY($10::text[])))'
    : '';
  // Keep the edge scans and the moved-device scan disjoint. Each branch can use
  // the device/time index instead of scanning the whole window for every device.
  const rawSamples = (deviceFilter, timeFilter) => `
       SELECT time, dev_eui, ${rawValue}, 1, lux
       FROM measurements
       WHERE ${deviceFilter} AND time BETWEEN $3 AND $4
         AND ${timeFilter} AND ${available} ${rawScopeFilter}`;
  const edgeDeviceFilter = 'dev_eui=ANY($2::text[])';
  const movedDeviceFilter = `dev_eui=ANY(ARRAY(
    SELECT device.dev_eui FROM unnest($2::text[]) AS device(dev_eui)
    WHERE NOT EXISTS (SELECT 1 FROM rollup_devices eligible WHERE eligible.dev_eui=device.dev_eui)
  ))`;
  const rawBranches = [
    rawSamples(edgeDeviceFilter, 'time < $5'),
    rawSamples(edgeDeviceFilter, 'time >= GREATEST($5, $6)'),
  ];
  if (scope) rawBranches.push(rawSamples(movedDeviceFilter, 'time >= $5 AND time < $6'));
  const params = [resolution, devEuis, from, to, firstFull, endFull];
  if (scope) params.push(scope.organizationId, scope.sectionId, scope.contextIds, scope.legacyDevEuis);
  const { rows } = await query(
    `WITH ${rollupDevices} samples AS (
       SELECT bucket_start AS sample_time, dev_eui, ${columns[0]} AS total,
              ${columns[1]} AS n, lux_max AS peak
       FROM measurement_rollups
       WHERE bucket_minutes=$1 AND dev_eui=ANY($2::text[])
         AND bucket_start >= $5 AND bucket_start < $6 ${rollupFilter}
       UNION ALL
       ${rawBranches.join(' UNION ALL ')}
     ), node_values AS (
       SELECT chart_step,
              to_timestamp(floor(extract(epoch FROM sample_time) / (chart_step * 60)) * (chart_step * 60)) AS observed_at,
              dev_eui, SUM(total) / NULLIF(SUM(n), 0) AS average_value, MAX(peak) AS peak_value
       FROM samples
       CROSS JOIN (VALUES ${chartSteps}) AS chart(chart_step)
       WHERE total IS NOT NULL AND n > 0
       GROUP BY chart_step, observed_at, dev_eui
     )
     SELECT chart_step, observed_at, ${sectionAggregation} AS value
     FROM node_values
     WHERE ${nodeValue} IS NOT NULL
     GROUP BY chart_step, observed_at
     ORDER BY observed_at ASC`,
    params
  );
  const toPoints = (bucketRows) => bucketRows.map((row) => ({ observedAt: row.observed_at, value: Number(row.value) }));
  if (!includeHourly) return toPoints(rows);
  return {
    points: toPoints(rows.filter(row => row.chart_step === stepMinutes)),
    hourly: toPoints(rows.filter(row => row.chart_step === 60))
  };
}
