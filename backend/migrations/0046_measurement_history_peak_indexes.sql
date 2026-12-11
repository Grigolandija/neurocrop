-- Order eligible raw observations by value and timestamp within each sensor.
-- On a live database, prebuild these definitions with CREATE INDEX CONCURRENTLY.
CREATE INDEX IF NOT EXISTS idx_measurements_air_temp_peak
  ON measurements (dev_eui, temperature DESC, time ASC)
  INCLUDE (diagnostic_context_id)
  WHERE temperature IS NOT NULL
    AND ((raw_object->'sensors'->'sht45'->>'present') IS NULL
      OR lower(raw_object->'sensors'->'sht45'->>'present') IN ('true', '1'));

CREATE INDEX IF NOT EXISTS idx_measurements_soil_ec_peak
  ON measurements (dev_eui, soil_ec DESC, time ASC)
  INCLUDE (diagnostic_context_id)
  WHERE soil_ec IS NOT NULL
    AND ((raw_object->'sensors'->'soil_ec_probe'->>'present') IS NULL
      OR lower(raw_object->'sensors'->'soil_ec_probe'->>'present') IN ('true', '1'));
