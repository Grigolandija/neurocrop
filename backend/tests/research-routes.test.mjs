import assert from 'node:assert/strict';
import test from 'node:test';
import { pool } from '../db.js';
import { registerResearchRoutes } from '../diagnostics/research.js';

const routes = new Map();
registerResearchRoutes({
  get: (path, ...handlers) => routes.set('GET ' + path, handlers),
  post: (path, ...handlers) => routes.set('POST ' + path, handlers),
  patch: (path, ...handlers) => routes.set('PATCH ' + path, handlers),
});

const path = '/research/areas/:areaId/experiments';
const owner = { organizationId: 'lab', organizationPlan: 'research', role: 'owner' };
const viewer = { ...owner, role: 'viewer' };
const groups = [
  { name: 'Control', role: 'control', nodeIds: ['a'] },
  { name: 'Treatment', role: 'treatment', nodeIds: ['b', 'c'] },
  { name: 'No data', role: 'treatment', nodeIds: ['d'] },
];
const experiment = {
  groups, name: 'Trial', status: 'active', revision: 1,
  startsAt: '2026-12-16T17:30:00Z', endsAt: '2026-12-16T17:50:00Z',
};

async function request(method, route, overrides = {}) {
  const handlers = routes.get(method + ' ' + route);
  const req = { user: owner, params: { areaId: 'room', id: 'trial' }, query: {}, ...overrides };
  const result = { status: 200 };
  const res = {
    set: () => res,
    status: (status) => { result.status = status; return res; },
    json: (body) => { result.body = body; return res; },
  };
  let index = 0;
  const pending = [];
  const next = (error) => {
    if (error) throw error;
    pending.push(handlers[index++](req, res, next));
  };
  next();
  for (const step of pending) await step;
  return result;
}

test('viewers can compare tenant-scoped readings with equal weight per sensor', async (t) => {
  const query = t.mock.method(pool, 'query', async (sql, params) => {
    if (sql.includes('FROM research_experiments')) {
      assert.deepEqual(params, ['lab', 'room', 'trial']);
      return { rows: [experiment] };
    }
    assert.match(sql, /dc\.organization_id=\$1 AND dc\.area_id=\$2/);
    assert.deepEqual(params, ['lab', 'room', ['a', 'b', 'c', 'd'], experiment.startsAt, experiment.endsAt]);
    return { rows: [{ id: 'a', mean: 20, samples: 3 }, { id: 'b', mean: 22, samples: 10 }, { id: 'c', mean: 24, samples: 1 }] };
  });
  const result = await request('GET', path + '/:id/results', { user: viewer, query: { metric: 'airTemp' } });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.groups.map(({ mean, delta, reporting, samples }) => ({ mean, delta, reporting, samples })), [
    { mean: 20, delta: null, reporting: 1, samples: 3 },
    { mean: 23, delta: 3, reporting: 2, samples: 11 },
    { mean: null, delta: null, reporting: 0, samples: 0 },
  ]);
  assert.equal(query.mock.callCount(), 2);
});

test('viewers cannot write experiments and owners cannot assign a node twice', async (t) => {
  const query = t.mock.method(pool, 'query', () => assert.fail('Invalid request reached the database'));
  const viewerResult = await request('POST', path, { user: viewer, body: experiment });
  assert.equal(viewerResult.status, 403);
  const monitoringViewer = await request('POST', path, {
    user: { ...viewer, organizationPlan: 'monitoring' }, body: experiment,
  });
  assert.equal(monitoringViewer.body.error.code, 'FORBIDDEN');
  const duplicate = { ...experiment, groups: [groups[0], { ...groups[1], nodeIds: ['a'] }] };
  const duplicateResult = await request('POST', path, { body: duplicate });
  assert.equal(duplicateResult.status, 400);
  assert.equal(query.mock.callCount(), 0);
});

test('another organization receives no experiment and its calibration history stays scoped', async (t) => {
  t.mock.method(pool, 'query', async (sql, params) => {
    assert.equal(params[0], 'another');
    assert.match(sql, /organization_id=\$1/);
    return { rows: [] };
  });
  const user = { ...owner, organizationId: 'another' };
  const result = await request('GET', path + '/:id/results', { user, query: { metric: 'airTemp' } });
  assert.equal(result.status, 404);
  const history = await request('GET', '/research/calibrations', { user, query: { node: 'a', after: 'foreign-record' } });
  assert.deepEqual(history.body, { nodes: [], records: [], next: null });
});

test('Research requires the active organization plan even for a platform admin', async (t) => {
  const query = t.mock.method(pool, 'query', () => assert.fail('Restricted request reached the database'));
  for (const organizationPlan of ['monitoring', 'intelligence', undefined]) {
    const user = { ...owner, isPlatformAdmin: true, organizationPlan };
    const results = await request('GET', path + '/:id/results', { user, query: { metric: 'airTemp' } });
    const history = await request('GET', '/research/calibrations', { user });
    assert.equal(results.status, 403);
    assert.equal(results.body.error.code, 'PLAN_REQUIRED');
    assert.equal(history.status, 403);
  }
  assert.equal(query.mock.callCount(), 0);
});
