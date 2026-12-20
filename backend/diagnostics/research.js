import { randomUUID } from 'node:crypto';
import { pool } from '../db.js';
import { requireUserAuth, requireRole } from '../auth-users.js';
import { requireOrganizationFeature } from '../organization-plans.js';
import { METRIC_TO_COLUMN, historyPresenceCondition } from '../metrics.js';

const research = requireOrganizationFeature('research');
const writers = requireRole('owner', 'admin', 'grower');
const fields = `id, name, notes, status, starts_at AS "startsAt", ends_at AS "endsAt", groups, revision`;
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const handler = (fn) => async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    await fn(req, res, req.user.organizationId);
  } catch (error) {
    if (error.status >= 400 && error.status < 500) {
      return res.status(error.status).json({ error: { code: 'RESEARCH_ERROR', message: error.message } });
    }
    next(error);
  }
};

async function areaNodes(orgId, areaId) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (id) id, COALESCE(NULLIF(name, ''), id) AS name
     FROM (
       SELECT dev_eui AS id, name, 0 AS priority, created_at FROM nodes WHERE organization_id=$1 AND area_id=$2
       UNION ALL
       SELECT node_id, snapshot->>'nodeName', 1, created_at FROM diagnostic_contexts WHERE organization_id=$1 AND area_id=$2
     ) candidates ORDER BY id, priority, created_at DESC`,
    [orgId, areaId],
  );
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

function parseExperiment(body) {
  const { name, notes = '', status, startsAt, endsAt, groups } = body || {};
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 120 ||
      typeof notes !== 'string' || notes.length > 2000 ||
      !['draft', 'active', 'completed'].includes(status)) {
    fail(400, 'Enter a name and a valid experiment status.');
  }
  const start = typeof startsAt === 'string' ? Date.parse(startsAt) : NaN;
  const end = typeof endsAt === 'string' ? Date.parse(endsAt) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    fail(400, 'The experiment must end after it starts.');
  }
  if (!Array.isArray(groups) || groups.length < 2 || groups.length > 12) {
    fail(400, 'Choose one control group and up to eleven treatment groups.');
  }
  const assigned = new Set();
  const names = new Set();
  const cleanGroups = groups.map((group, index) => {
    const groupName = typeof group?.name === 'string' ? group.name.trim() : '';
    if (!groupName || groupName.length > 80 || names.has(groupName.toLowerCase())) {
      fail(400, 'Give each group a different name.');
    }
    names.add(groupName.toLowerCase());
    if (!Array.isArray(group.nodeIds) || !group.nodeIds.length || group.nodeIds.length > 100) {
      fail(400, 'Assign at least one node to each group.');
    }
    for (const id of group.nodeIds) {
      if (typeof id !== 'string' || !id || id.length > 128 || assigned.has(id)) {
        fail(400, 'Each node can belong to only one group in the experiment.');
      }
      assigned.add(id);
    }
    return { name: groupName, role: index === 0 ? 'control' : 'treatment', nodeIds: group.nodeIds };
  });
  if (assigned.size > 100) fail(400, 'Choose no more than 100 nodes per experiment.');
  return { name: name.trim(), notes: notes.trim(), status, startsAt: new Date(start), endsAt: new Date(end), groups: cleanGroups };
}

async function experimentFor(orgId, areaId, id) {
  const { rows: [experiment] } = await pool.query(
    `SELECT ${fields} FROM research_experiments WHERE organization_id=$1 AND area_id=$2 AND id=$3`,
    [orgId, areaId, id],
  );
  if (!experiment) fail(404, 'Experiment not found.');
  return experiment;
}

async function saveExperiment(req, res, orgId) {
  const { areaId, id } = req.params;
  const { name, notes, status, startsAt, endsAt, groups } = parseExperiment(req.body);
  const existing = id ? await experimentFor(orgId, areaId, id) : null;
  if (!existing && !(await pool.query('SELECT 1 FROM areas WHERE organization_id=$1 AND id=$2', [orgId, areaId])).rowCount) {
    fail(404, 'Area not found.');
  }
  const allowed = new Set((await areaNodes(orgId, areaId)).map((node) => node.id));
  for (const group of existing?.groups ?? []) for (const nodeId of group.nodeIds) allowed.add(nodeId);
  if (groups.some((group) => group.nodeIds.some((nodeId) => !allowed.has(nodeId)))) {
    fail(400, 'All selected nodes must belong to this area or have recorded history here.');
  }
  const values = [name, notes, status, startsAt, endsAt, JSON.stringify(groups)];
  const { rows: [saved] } = existing
    ? await pool.query(
      `UPDATE research_experiments
       SET name=$4, notes=$5, status=$6, starts_at=$7, ends_at=$8, groups=$9,
           revision=revision+1, updated_at=now()
       WHERE organization_id=$1 AND area_id=$2 AND id=$3 AND revision=$10 RETURNING ${fields}`,
      [orgId, areaId, id, ...values, Number.isInteger(req.body.revision) ? req.body.revision : 0],
    )
    : await pool.query(
      `INSERT INTO research_experiments (organization_id, area_id, id, name, notes, status, starts_at, ends_at, groups)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${fields}`,
      [orgId, areaId, randomUUID(), ...values],
    );
  if (!saved) fail(409, 'Another user updated the experiment. Reload it before saving.');
  res.status(existing ? 200 : 201).json(saved);
}

export function registerResearchRoutes(app) {
  const root = '/research/areas/:areaId';
  app.get(root, requireUserAuth, research, handler(async (req, res, orgId) => {
    const { areaId } = req.params;
    if (!(await pool.query('SELECT 1 FROM areas WHERE organization_id=$1 AND id=$2', [orgId, areaId])).rowCount) {
      fail(404, 'Area not found.');
    }
    const [{ rows: experiments }, nodes] = await Promise.all([
      pool.query(`SELECT ${fields} FROM research_experiments WHERE organization_id=$1 AND area_id=$2 ORDER BY updated_at DESC, id`, [orgId, areaId]),
      areaNodes(orgId, areaId),
    ]);
    res.json({ experiments, nodes });
  }));

  app.post(`${root}/experiments`, requireUserAuth, writers, research, handler(saveExperiment));
  app.patch(`${root}/experiments/:id`, requireUserAuth, writers, research, handler(saveExperiment));

  app.get(`${root}/experiments/:id/results`, requireUserAuth, research, handler(async (req, res, orgId) => {
    const { areaId, id } = req.params;
    const metric = req.query.metric;
    if (typeof metric !== 'string' || !Object.hasOwn(METRIC_TO_COLUMN, metric)) fail(400, 'Unknown metric.');
    const column = METRIC_TO_COLUMN[metric];
    const experiment = await experimentFor(orgId, areaId, id);
    const nodeIds = experiment.groups.flatMap((group) => group.nodeIds);
    const { rows } = await pool.query(
      `SELECT m.dev_eui AS id, avg(m.${column}) AS mean, count(*)::int AS samples
       FROM measurements m
       JOIN diagnostic_contexts dc ON dc.organization_id=$1 AND dc.area_id=$2
         AND dc.id=m.diagnostic_context_id AND dc.node_id=m.dev_eui
       WHERE m.dev_eui=ANY($3::text[]) AND m.time >= $4 AND m.time < $5 AND m.${column} IS NOT NULL
         AND ${historyPresenceCondition(metric)}
       GROUP BY m.dev_eui`,
      [orgId, areaId, nodeIds, experiment.startsAt, experiment.endsAt],
    );
    const perNode = new Map(rows.map(({ id: nodeId, mean, samples }) => [nodeId, { mean: Number(mean), samples }]));
    const groups = experiment.groups.map((group) => {
      const nodes = group.nodeIds.flatMap((nodeId) => perNode.has(nodeId) ? [perNode.get(nodeId)] : []);
      return {
        name: group.name, role: group.role, assigned: group.nodeIds.length, reporting: nodes.length,
        samples: nodes.reduce((sum, node) => sum + node.samples, 0),
        mean: nodes.length ? nodes.reduce((sum, node) => sum + node.mean, 0) / nodes.length : null,
      };
    });
    const control = groups[0].mean;
    res.json({
      metric,
      groups: groups.map((group) => ({
        ...group,
        delta: group.role === 'treatment' && group.mean != null && control != null ? group.mean - control : null,
      })),
    });
  }));

  app.get('/research/calibrations', requireUserAuth, research, handler(async (req, res, orgId) => {
    const node = typeof req.query.node === 'string' && req.query.node ? req.query.node : null;
    const after = typeof req.query.after === 'string' && req.query.after ? req.query.after : null;
    const [{ rows: nodes }, { rows: records }] = await Promise.all([
      pool.query(
        `SELECT DISTINCT ON (id) id, COALESCE(NULLIF(name, ''), id) AS name, available
         FROM (
           SELECT dev_eui AS id, name, true AS available FROM nodes WHERE organization_id=$1
           UNION ALL
           SELECT DISTINCT node_id, NULL, false FROM diagnostic_calibrations WHERE organization_id=$1
         ) entries ORDER BY id, available DESC`,
        [orgId],
      ),
      pool.query(
        `SELECT c.id, c.node_id AS "nodeId", c.port, c.calibrated_at AS "calibratedAt",
                c.expires_at AS "expiresAt", c.reference, c.uncertainty, c.coefficients
         FROM diagnostic_calibrations c
         WHERE c.organization_id=$1 AND ($2::text IS NULL OR c.node_id=$2)
           AND ($3::text IS NULL OR (c.calibrated_at, c.id) <
             (SELECT calibrated_at, id FROM diagnostic_calibrations WHERE organization_id=$1 AND id=$3))
         ORDER BY c.calibrated_at DESC, c.id DESC LIMIT 51`,
        [orgId, node, after],
      ),
    ]);
    const page = records.slice(0, 50);
    res.json({
      nodes: nodes.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
      records: page,
      next: records.length > 50 ? page.at(-1).id : null,
    });
  }));
}
