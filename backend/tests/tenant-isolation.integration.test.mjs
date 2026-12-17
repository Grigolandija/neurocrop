import assert from 'node:assert/strict';
import test from 'node:test';

const baseUrl = String(process.env.TENANT_TEST_BASE_URL || '').replace(/\/$/, '');
const tenantA = {
  email: process.env.TENANT_A_EMAIL || '',
  password: process.env.TENANT_A_PASSWORD || ''
};
const tenantB = {
  email: process.env.TENANT_B_EMAIL || '',
  password: process.env.TENANT_B_PASSWORD || ''
};
const configured = process.env.RUN_API_INTEGRATION === 'true'
  && Boolean(baseUrl && tenantA.email && tenantA.password && tenantB.email && tenantB.password);

async function login(credentials) {
  const response = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(credentials)
  });
  assert.equal(response.status, 200, `Login failed for ${credentials.email}`);
  const cookie = response.headers.getSetCookie?.()[0] || response.headers.get('set-cookie');
  assert.ok(cookie, `No session cookie returned for ${credentials.email}`);
  return cookie.split(';', 1)[0];
}

async function api(cookie, path, options = {}) {
  return fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      Accept: 'application/json',
      Cookie: cookie,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  });
}

async function json(cookie, path) {
  const response = await api(cookie, path);
  assert.equal(response.status, 200, `${path} returned ${response.status}`);
  return response.json();
}

function collectDashboardIds(payload) {
  const areas = payload.sites || [];
  return {
    areaIds: new Set(areas.map((area) => area.id)),
    sectionIds: new Set(areas.flatMap((area) => (area.zones || []).map((section) => section.id))),
    nodeIds: new Set(areas.flatMap((area) => (area.zones || []).flatMap((section) => (section.batteryNodes || []).map((node) => node.devEui))))
  };
}

test('tenant A cannot discover or access tenant B resources', { skip: !configured }, async () => {
  const [cookieA, cookieB] = await Promise.all([login(tenantA), login(tenantB)]);
  const [dashboardA, dashboardB, profilesA, profilesB] = await Promise.all([
    json(cookieA, '/dashboard'),
    json(cookieB, '/dashboard'),
    json(cookieA, '/crop-profiles'),
    json(cookieB, '/crop-profiles')
  ]);
  const idsA = collectDashboardIds(dashboardA);
  const idsB = collectDashboardIds(dashboardB);

  for (const id of idsB.areaIds) assert.equal(idsA.areaIds.has(id), false, `Tenant B area leaked into tenant A dashboard: ${id}`);
  for (const id of idsB.sectionIds) assert.equal(idsA.sectionIds.has(id), false, `Tenant B section leaked into tenant A dashboard: ${id}`);
  for (const id of idsB.nodeIds) assert.equal(idsA.nodeIds.has(id), false, `Tenant B node leaked into tenant A dashboard: ${id}`);

  const areaB = dashboardB.sites?.[0];
  const sectionB = areaB?.zones?.[0];
  assert.ok(areaB && sectionB, 'Tenant B fixture must contain at least one Area and Section');

  const foreignSections = await json(cookieA, `/sections?areaId=${encodeURIComponent(areaB.id)}`);
  assert.deepEqual(foreignSections.sections, [], 'Tenant A discovered sections through tenant B areaId');

  const foreignNodes = await json(cookieA, `/nodes?sectionId=${encodeURIComponent(sectionB.id)}`);
  assert.deepEqual(foreignNodes.nodes, [], 'Tenant A discovered nodes through tenant B sectionId');

  for (const path of [
    `/readings/latest?sectionId=${encodeURIComponent(sectionB.id)}`,
    `/history?sectionId=${encodeURIComponent(sectionB.id)}&metric=airTemp`,
    `/analytics/section?sectionId=${encodeURIComponent(sectionB.id)}&metric=airTemp&range=24h&includeReportingModes=true`,
    `/exports/measurements.csv?sectionId=${encodeURIComponent(sectionB.id)}`
  ]) {
    const response = await api(cookieA, path);
    assert.equal(response.status, 404, `Cross-tenant read was not hidden for ${path}`);
  }

  const sectionA = dashboardA.sites?.flatMap(area => area.zones || []).find(section => section.batteryNodes?.length);
  assert.ok(sectionA, 'Tenant A fixture must contain an assigned Node');
  const analytics = await json(cookieA,
    `/analytics/section?sectionId=${encodeURIComponent(sectionA.id)}&metric=airTemp&range=24h&includeReportingModes=true`);
  assert.ok(Array.isArray(analytics.reportingModeAssignments));
  assert.ok(Array.isArray(analytics.reportingModes));
  for (const assignment of analytics.reportingModeAssignments) {
    assert.equal(idsB.nodeIds.has(assignment.devEui), false, 'Another tenant’s reporting assignment was exposed');
    assert.equal(typeof assignment.assigned, 'boolean');
    assert.ok(Number.isFinite(Date.parse(assignment.occurredAt)));
  }

  const areaPatch = await api(cookieA, `/areas/${encodeURIComponent(areaB.id)}`, {
    method: 'PATCH', body: JSON.stringify({ name: areaB.name })
  });
  assert.equal(areaPatch.status, 404, 'Tenant A could update tenant B Area');

  const sectionPatch = await api(cookieA, `/sections/${encodeURIComponent(sectionB.id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ areaId: areaB.id, name: sectionB.name, cropProfile: sectionB.profile })
  });
  assert.ok([400, 404].includes(sectionPatch.status), 'Tenant A could update tenant B Section');

  const foreignAlertId = `metric:${areaB.id}:${sectionB.id}:airTemp`;
  const foreignAlert = await api(cookieA, `/alerts/${encodeURIComponent(foreignAlertId)}/acknowledge`, {
    method: 'POST',
    body: JSON.stringify({})
  });
  assert.equal(foreignAlert.status, 404, 'Tenant A could acknowledge tenant B alert');

  const foreignIntervention = await api(cookieA, '/interventions', {
    method: 'POST',
    body: JSON.stringify({
      sectionId: sectionB.id,
      actionType: 'CROSS_TENANT_TEST',
      performedAt: new Date().toISOString()
    })
  });
  assert.equal(foreignIntervention.status, 404, 'Tenant A could create an intervention in tenant B Section');

  const profileIdsA = new Set((profilesA.profiles || []).map((profile) => profile.id));
  const foreignProfile = (profilesB.profiles || []).find((profile) => !profileIdsA.has(profile.id));
  if (foreignProfile) {
    const profilePatch = await api(cookieA, `/crop-profiles/${encodeURIComponent(foreignProfile.id)}`, {
      method: 'PATCH',
      body: JSON.stringify(foreignProfile)
    });
    assert.equal(profilePatch.status, 404, 'Tenant A could update tenant B crop profile');
  }

  const nodeB = sectionB.batteryNodes?.find((node) => node.devEui);
  if (nodeB) {
    const sensorResponse = await api(cookieA, `/nodes/${encodeURIComponent(nodeB.devEui)}/sensors`);
    assert.equal(sensorResponse.status, 404, 'Tenant A could read tenant B node sensors');

    const nodePatch = await api(cookieA, `/nodes/${encodeURIComponent(nodeB.devEui)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: nodeB.name || nodeB.devEui, sectionId: sectionB.id })
    });
    assert.equal(nodePatch.status, 404, 'Tenant A could update tenant B node');
  }
});

const viewerFixture = {
  email: process.env.TENANT_VIEWER_EMAIL || '',
  password: process.env.TENANT_VIEWER_PASSWORD || ''
};

const switchingFixture = {
  email: process.env.TENANT_SWITCH_EMAIL || '',
  password: process.env.TENANT_SWITCH_PASSWORD || ''
};

const farmA = { id: 'org-ci-a', area: 'area-ci-a', section: 'section-ci-a', node: '00000000000000a1', nodeName: 'CI Node A' };
const farmB = { id: 'org-ci-b', area: 'area-ci-b', section: 'section-ci-b', node: '00000000000000b1', nodeName: 'CI Node B' };

function sessionCookie(response) {
  const values = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')];
  const cookie = values.find(value => value?.startsWith('neurocrop_session='));
  assert.ok(cookie, 'Expected a NeuroCrop session cookie');
  return cookie.split(';', 1)[0];
}

function write(cookie, method, path, body) {
  return api(cookie, path, { method, body: JSON.stringify(body) });
}

async function assertActiveFarm(cookie, farm, role) {
  const { user } = await json(cookie, '/auth/me');
  assert.equal(user.organizationId, farm.id);
  assert.equal(user.role, role);
}

async function assertFarmReads(cookie, own, other) {
  const [dashboard, inventory, sections, areas] = await Promise.all([
    json(cookie, '/dashboard'),
    json(cookie, '/nodes'),
    json(cookie, '/sections'),
    json(cookie, '/areas')
  ]);
  const ids = collectDashboardIds(dashboard);
  assert.ok(ids.areaIds.has(own.area));
  assert.ok(ids.sectionIds.has(own.section));
  assert.ok(ids.nodeIds.has(own.node));
  assert.ok(!ids.areaIds.has(other.area));
  assert.ok(!ids.sectionIds.has(other.section));
  assert.ok(!ids.nodeIds.has(other.node));
  for (const [actual, permitted, forbidden] of [
    [inventory.nodes.map(node => node.devEui), own.node, other.node],
    [sections.sections.map(section => section.id), own.section, other.section],
    [areas.areas.map(area => area.id), own.area, other.area]
  ]) {
    assert.ok(actual.includes(permitted));
    assert.ok(!actual.includes(forbidden));
  }

  const ownHistory = await json(cookie, `/history?sectionId=${own.section}&devEui=${own.node}&metric=airTemp`);
  assert.ok(ownHistory.points.some(point => Number.isFinite(point.value)));
  const historyWindow = new URLSearchParams({
    from: new Date(Date.now() - 86400000).toISOString(),
    to: new Date().toISOString()
  });
  const ownMetrics = await json(cookie, `/history/node-metrics?sectionId=${own.section}&devEuis=${own.node}&${historyWindow}`);
  assert.ok(ownMetrics.metrics.includes('airTemp'));
  const csv = await api(cookie, `/exports/measurements.csv?areaId=${own.area}&layout=table&metrics=airTemp`);
  assert.equal(csv.status, 200);
  const content = await csv.text();
  assert.ok(content.includes(own.nodeName));
  assert.ok(!content.includes(other.nodeName));

  for (const path of [
    `/nodes/${other.node}/sensors`,
    `/areas/${other.area}/map`,
    `/history?sectionId=${other.section}&metric=airTemp`,
    `/history?sectionId=${own.section}&devEui=${other.node}&metric=airTemp`,
    `/history/node-metrics?sectionId=${other.section}&devEuis=${other.node}&${historyWindow}`,
    `/history/node-metrics?sectionId=${own.section}&devEuis=${own.node},${other.node}&${historyWindow}`,
    `/exports/measurements.csv?areaId=${other.area}`,
    `/exports/measurements.csv?sectionId=${other.section}`
  ]) {
    const response = await api(cookie, path);
    assert.equal(response.status, 404, path);
    await response.body?.cancel();
  }
  const exportWithForeignNode = await api(cookie, `/exports/measurements.csv?areaId=${own.area}&devEuis=${other.node}`);
  assert.equal(exportWithForeignNode.status, 400);
  const forgedContext = await api(cookie, `/sections?organizationId=${other.id}`, {
    headers: { 'X-Organization-Id': other.id }
  });
  assert.equal(forgedContext.status, 200);
  const { sections: scopedSections } = await forgedContext.json();
  assert.ok(scopedSections.some(section => section.id === own.section));
  assert.ok(!scopedSections.some(section => section.id === other.section));
}

async function assertViewerCannotWrite(cookie, farm, foreignFarm) {
  for (const [method, path, body] of [
    ['POST', '/areas', { name: 'Viewer write denied' }],
    ['PATCH', `/areas/${farm.area}`, { name: 'Viewer write denied' }],
    ['DELETE', `/areas/${farm.area}`, {}],
    ['PATCH', `/sections/${farm.section}`, { areaId: farm.area, name: 'Viewer write denied' }],
    ['PATCH', `/nodes/${farm.node}`, { name: 'Viewer write denied' }],
    ['PATCH', `/nodes/${farm.node}/sensors/sht45`, { heightCm: 200 }],
    ['PATCH', '/farm-plan', { revision: 1, plan: {} }],
    ['PATCH', `/areas/${farm.area}/map`, { revision: 1 }],
    ['POST', '/crop-profiles', { id: 'viewer-denied', name: 'Viewer write denied' }],
    ['POST', '/interventions', { sectionId: farm.section, actionType: 'CHECK_VENTILATION' }],
    ['POST', `/alerts/${encodeURIComponent(`metric:${farm.area}:${farm.section}:airTemp`)}/acknowledge`, {}],
    ['POST', '/diagnostic-reports', { areaId: farm.area }],
    ['PATCH', '/organization', { name: 'Viewer write denied' }],
    ['PATCH', `/areas/${foreignFarm.area}`, { name: 'Viewer write denied' }]
  ]) {
    const result = await write(cookie, method, path, body);
    assert.equal(result.status, 403, `${method} ${path}`);
    const payload = await result.json();
    assert.equal(payload.error?.code, 'FORBIDDEN', `${method} ${path}`);
  }
}

test('single-farm viewer can read own telemetry but cannot switch or write', { skip: !configured }, async () => {
  assert.ok(viewerFixture.email && viewerFixture.password, 'Set TENANT_VIEWER_EMAIL and TENANT_VIEWER_PASSWORD');
  const cookie = await login(viewerFixture);
  await assertActiveFarm(cookie, farmA, 'viewer');
  const { organizations } = await json(cookie, '/auth/organizations');
  assert.deepEqual(organizations.map(({ id, role }) => [id, role]), [[farmA.id, 'viewer']]);
  const denied = await write(cookie, 'POST', '/auth/switch-organization', { organizationId: farmB.id });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('set-cookie'), null);
  await assertActiveFarm(cookie, farmA, 'viewer');
  await assertFarmReads(cookie, farmA, farmB);
  await assertViewerCannotWrite(cookie, farmA, farmB);
});

test('switching from owner to viewer scopes reads and permissions to the selected farm', { skip: !configured }, async () => {
  assert.ok(switchingFixture.email && switchingFixture.password, 'Set TENANT_SWITCH_EMAIL and TENANT_SWITCH_PASSWORD');
  const ownerCookie = await login(switchingFixture);
  const independentOwnerCookie = await login(switchingFixture);
  await assertActiveFarm(ownerCookie, farmA, 'owner');
  await assertFarmReads(ownerCookie, farmA, farmB);
  const foreignWrite = await write(ownerCookie, 'PATCH', `/areas/${farmB.area}`, { name: 'Owner scope denied' });
  assert.equal(foreignWrite.status, 404);

  // A positive write control keeps the viewer assertions from passing on a broken route.
  const ownerWrite = await write(ownerCookie, 'PATCH', `/areas/${farmA.area}`, { name: 'CI Area A' });
  assert.equal(ownerWrite.status, 200);

  const changed = await write(ownerCookie, 'POST', '/auth/switch-organization', { organizationId: farmB.id });
  assert.equal(changed.status, 200);
  const viewerCookie = sessionCookie(changed);
  const revoked = await api(ownerCookie, '/auth/me');
  assert.equal(revoked.status, 401);
  await assertActiveFarm(independentOwnerCookie, farmA, 'owner');
  await assertActiveFarm(viewerCookie, farmB, 'viewer');
  await assertFarmReads(viewerCookie, farmB, farmA);
  await assertViewerCannotWrite(viewerCookie, farmB, farmA);

  const restored = await write(viewerCookie, 'POST', '/auth/switch-organization', { organizationId: farmA.id });
  assert.equal(restored.status, 200);
  await assertActiveFarm(sessionCookie(restored), farmA, 'owner');
});
