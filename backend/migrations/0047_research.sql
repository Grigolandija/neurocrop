CREATE TABLE research_experiments (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  area_id TEXT NOT NULL,
  name TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'completed')),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL CHECK (ends_at > starts_at),
  groups JSONB NOT NULL CHECK (jsonb_typeof(groups) = 'array'),
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, area_id) REFERENCES areas(organization_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_research_experiments_area
  ON research_experiments (organization_id, area_id, updated_at DESC);

CREATE INDEX idx_diagnostic_calibrations_node_history
  ON diagnostic_calibrations (organization_id, node_id, calibrated_at DESC, id DESC);

CREATE INDEX idx_diagnostic_calibrations_org_history
  ON diagnostic_calibrations (organization_id, calibrated_at DESC, id DESC);
