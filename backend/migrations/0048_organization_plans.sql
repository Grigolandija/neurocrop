-- Existing workspaces keep all features available before plans were enforced.
ALTER TABLE organizations ADD COLUMN subscription_plan TEXT NOT NULL DEFAULT 'research'
  CHECK (subscription_plan IN ('monitoring', 'intelligence', 'research'));
ALTER TABLE organizations ALTER COLUMN subscription_plan SET DEFAULT 'monitoring';

CREATE TABLE organization_plan_changes (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  previous_plan TEXT NOT NULL,
  new_plan TEXT NOT NULL,
  changed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (previous_plan <> new_plan)
);
CREATE INDEX idx_organization_plan_changes ON organization_plan_changes (organization_id, id DESC);
