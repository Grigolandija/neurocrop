import { METRIC_SENSOR_KEYS } from './metric-registry.js';

export {
  METRIC_INTERVAL_SEC,
  METRIC_LABELS,
  METRIC_MAP,
  METRIC_SENSOR_KEYS,
  METRIC_TO_COLUMN,
  METRIC_UNITS
} from './metric-registry.js';

export function historicalSensorPresenceCondition(sensorPath) {
  const value = `raw_object->'sensors'->'${sensorPath}'->>'present'`;
  return `(${value} IS NULL OR lower(${value}) IN ('true', '1'))`;
}

export function historyPresenceCondition(metric) {
  const sensorPath = METRIC_SENSOR_KEYS[metric];
  return sensorPath ? historicalSensorPresenceCondition(sensorPath) : 'TRUE';
}
