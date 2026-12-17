import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';

const baseUrl = String(process.env.TENANT_TEST_BASE_URL || '').replace(/\/$/, '');
const email = process.env.TENANT_A_EMAIL || '';
const password = process.env.TENANT_A_PASSWORD || '';
const configured = process.env.RUN_API_INTEGRATION === 'true' && Boolean(baseUrl && email && password);

async function request(cookie, path, method = 'GET', body) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
}

async function json(cookie, path, method = 'GET', body, expected = 200) {
  const response = await request(cookie, path, method, body);
  const payload = response.status === 204 ? null : await response.json();
  assert.equal(response.status, expected, `${method} ${path}: ${response.status} ${JSON.stringify(payload)}`);
  return payload;
}

test('authenticated CRUD, scoring, Trends and CSV flow', { skip: !configured }, async () => {
  const login = await request('', '/auth/login', 'POST', { email, password });
  assert.equal(login.status, 200);
  const cookie = (login.headers.getSetCookie?.()[0] || login.headers.get('set-cookie')).split(';', 1)[0];
  const suffix = Date.now().toString(36);
  const profileId = `ci-${suffix}`;
  const devEui = randomBytes(8).toString('hex');
  let areaId;
  let sectionId;

  try {
    const area = await json(cookie, '/areas', 'POST', {
      name: `CI Area ${suffix}`, kind: 'Greenhouse', location: 'CI test facility'
    }, 201);
    areaId = area.area.id;
    assert.equal(area.area.kind, 'Greenhouse');
    assert.equal(area.area.location, 'CI test facility');
    const updatedArea = await json(cookie, `/areas/${areaId}`, 'PATCH', {
      name: `CI Area ${suffix}`, kind: 'Trial facility', location: 'Updated CI location'
    });
    assert.equal(updatedArea.area.kind, 'Trial facility');
    assert.equal(updatedArea.area.location, 'Updated CI location');
    const renamedArea = await json(cookie, `/areas/${areaId}`, 'PATCH', { name: `CI Renamed Area ${suffix}` });
    assert.equal(renamedArea.area.kind, 'Trial facility');
    assert.equal(renamedArea.area.location, 'Updated CI location');
    const areaDirectory = await json(cookie, '/areas');
    assert.equal(areaDirectory.areas.find((item) => item.id === areaId)?.location, 'Updated CI location');
    await json(cookie, '/crop-profiles', 'POST', {
      id: profileId, name: `CI Profile ${suffix}`, heroName: 'CI Crop', stage: 'Test',
      metrics: { airTemp: { label: 'Air temperature', unit: 'degC', optimal: [18, 24], warning: [16, 26], critical: [14, 30], decimals: 1 } }
    }, 201);
    const section = await json(cookie, '/sections', 'POST', {
      areaId, name: `CI Section ${suffix}`, cropProfile: profileId
    }, 201);
    sectionId = section.section.id;
    const node = await json(cookie, '/nodes/register', 'POST', { devEui, sectionId, name: `CI Node ${suffix}` }, 201);
    assert.equal(node.node.sectionId, sectionId);
    const renamed = await json(cookie, `/nodes/${devEui}`, 'PATCH', { name: `CI Renamed ${suffix}`, sectionId });
    assert.equal(renamed.node.name, `CI Renamed ${suffix}`);
    const elevated = await json(cookie, `/nodes/${devEui}`, 'PATCH', { installationHeightCm: 175 });
    assert.equal(elevated.node.installationHeightCm, 175);
    const heightDirectory = await json(cookie, '/nodes');
    assert.equal(heightDirectory.nodes.find(n=>n.devEui===devEui).installationHeightCm, 175);
    const heightOnlyRename = await json(cookie, `/nodes/${devEui}`, 'PATCH', { name: `CI Renamed ${suffix}` });
    assert.equal(heightOnlyRename.node.installationHeightCm, 175);
    await json(cookie, `/nodes/${devEui}`, 'PATCH', { installationHeightCm: -1 }, 400);
    const clearedHeight = await json(cookie, `/nodes/${devEui}`, 'PATCH', { installationHeightCm: null });
    assert.equal(clearedHeight.node.installationHeightCm, null);


    const alertId = `metric:${areaId}:${sectionId}:airTemp`;
    const acknowledged = await json(cookie, `/alerts/${encodeURIComponent(alertId)}/acknowledge`, 'POST', {
      context: {
        id: alertId,
        kind: 'metric',
        tone: 'warning',
        siteId: areaId,
        siteName: `CI Renamed Area ${suffix}`,
        zoneId: sectionId,
        zoneName: `CI Section ${suffix}`,
        metricKey: 'airTemp',
        title: 'Air temperature outside target'
      }
    });
    assert.equal(acknowledged.alert.status, 'acknowledged');
    const alertDirectory = await json(cookie, '/alerts?status=all');
    assert.equal(alertDirectory.alerts.find((item) => item.id === alertId)?.context.metricKey, 'airTemp');
    const snoozed = await json(cookie, `/alerts/${encodeURIComponent(alertId)}/snooze`, 'POST', { minutes: 5 });
    assert.equal(snoozed.alert.status, 'snoozed');
    const resolved = await json(cookie, `/alerts/${encodeURIComponent(alertId)}/resolve`, 'POST');
    assert.equal(resolved.alert.status, 'resolved');

    const intervention = await json(cookie, '/interventions', 'POST', {
      sectionId,
      alertId,
      metric: 'airTemp',
      actionType: 'CHECK_VENTILATION',
      note: 'CI operational workflow',
      performedAt: new Date().toISOString()
    }, 201);
    const outcome = await json(cookie, `/interventions/${intervention.intervention.id}/outcome`, 'PATCH', {
      status: 'successful',
      observedAt: new Date().toISOString(),
      beforeValue: 28.4,
      afterValue: 23.2,
      note: 'Returned to target'
    });
    assert.equal(outcome.intervention.outcome.status, 'successful');
    const interventionDirectory = await json(cookie, `/interventions?sectionId=${encodeURIComponent(sectionId)}`);
    assert.equal(interventionDirectory.interventions.find((item) => item.id === intervention.intervention.id)?.outcome.status, 'successful');

    const dashboard = await json(cookie, '/dashboard');
    const fixture = dashboard.sites.flatMap((site) => site.zones).find((zone) => zone.id === 'section-ci-a');
    assert.equal(typeof fixture.score, 'number');
    const fixtureDevEui = fixture.batteryNodes[0].devEui;
    const history = await json(cookie, '/history?sectionId=section-ci-a&metric=airTemp');
    assert.ok(history.points.length > 0);
    const rollupHistory = await json(cookie, '/history?sectionId=section-ci-a&metric=airTemp&stepMinutes=10&includeMaximum=true');
    assert.ok(rollupHistory.points.length > 0);
    assert.equal(rollupHistory.aggregation, 'section_average_10m');
    const maximum = rollupHistory.points.find(point => point.rawMaximum)?.rawMaximum;
    assert.equal(maximum?.value, 22);
    assert.ok(Number.isFinite(Date.parse(maximum.observedAt)));
    const csv = await request(cookie, `/exports/measurements.csv?sectionId=section-ci-a&devEuis=${fixtureDevEui}`);
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type') || '', /text\/csv/);
    const csvText = await csv.text();
    assert.match(csvText, /^sep=;\r?\nDate;Time \(Europe\/Vilnius\);.*Air temperature \(deg C\)/);
    assert.match(csvText, new RegExp(fixture.batteryNodes[0].name || fixtureDevEui, 'i'));
    assert.match(csvText, /Air temperature \(deg C\)/);

    const rawPath = `/exports/measurements.csv?sectionId=section-ci-a&devEuis=${fixtureDevEui}&metrics=airTemp&resolution=raw`;
    const originalCsv = await request(cookie, `${rawPath}&layout=table`);
    assert.equal(originalCsv.status, 200);
    const originalLines = (await originalCsv.text()).split(/\r?\n/);
    const name = fixture.batteryNodes[0].name || fixtureDevEui;
    assert.equal(originalLines[1], `${name} · Date and time (Vilnius);${name} · Air temperature (°C)`);
    assert.match(originalLines[2], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{3})?;22$/);

    const originalWorkbook = await request(cookie, `${rawPath}&format=xlsx`);
    assert.equal(originalWorkbook.status, 200);
    assert.match(originalWorkbook.headers.get('content-type'), /spreadsheetml/);
    const { unzipSync, strFromU8 } = await import('fflate');
    const originalSheet = strFromU8(unzipSync(new Uint8Array(await originalWorkbook.arrayBuffer()))['xl/worksheets/sheet1.xml']);
    assert.ok(originalSheet.includes(`${name} · Date and time (Vilnius)`));
    assert.match(originalSheet, /<c r="A2" s="2"><v>[^<]+<\/v><\/c><c r="B2" s="4"><v>22<\/v>/);
  } finally {
    if (sectionId) {
      await request(cookie, `/nodes/${devEui}`, 'DELETE');
      await request(cookie, `/sections/${sectionId}`, 'DELETE');
    }
    if (areaId) await request(cookie, `/areas/${areaId}`, 'DELETE');
    await request(cookie, `/crop-profiles/${profileId}`, 'DELETE');
  }
});

test('deleting an Area leaves its Nodes registered and unassigned', { skip: !configured }, async () => {
  const login = await request('', '/auth/login', 'POST', { email, password });
  assert.equal(login.status, 200);
  const cookie = (login.headers.getSetCookie?.()[0] || login.headers.get('set-cookie')).split(';', 1)[0];
  const suffix = `${Date.now().toString(36)}-delete`;
  const devEui = randomBytes(8).toString('hex');
  let areaId;
  let sectionId;

  try {
    const area = await json(cookie, '/areas', 'POST', { name: `Delete Area ${suffix}` }, 201);
    areaId = area.area.id;
    const section = await json(cookie, '/sections', 'POST', {
      areaId,
      name: `Delete Section ${suffix}`,
      cropProfile: 'default'
    }, 201);
    sectionId = section.section.id;
    await json(cookie, '/nodes/register', 'POST', {
      devEui,
      sectionId,
      name: `Unassigned Node ${suffix}`
    }, 201);

    const deleted = await json(cookie, `/areas/${areaId}`, 'DELETE');
    areaId = undefined;
    assert.equal(deleted.sections.affected, 1);
    assert.equal(deleted.sections.keptUnassigned, false);
    assert.equal(deleted.nodes.unassigned, 1);

    const nodeDirectory = await json(cookie, '/nodes');
    const retainedNode = nodeDirectory.nodes.find((item) => item.devEui === devEui);
    assert.ok(retainedNode, 'Node must remain in organization inventory');
    assert.equal(retainedNode.areaId, null);
    assert.equal(retainedNode.sectionId, null);

    const sectionDirectory = await json(cookie, '/sections');
    assert.equal(sectionDirectory.sections.some((item) => item.id === sectionId), false);
    sectionId = undefined;
  } finally {
    await request(cookie, `/nodes/${devEui}`, 'DELETE');
    if (sectionId) await request(cookie, `/sections/${sectionId}`, 'DELETE');
    if (areaId) await request(cookie, `/areas/${areaId}`, 'DELETE');
  }
});

test('an Area works without a user-created group and profile inheritance preserves Node identity and height', { skip: !configured }, async () => {
  const login = await request('', '/auth/login', 'POST', { email, password });
  assert.equal(login.status, 200);
  const cookie = (login.headers.getSetCookie?.()[0] || login.headers.get('set-cookie')).split(';', 1)[0];
  const devEui = randomBytes(8).toString('hex');
  let areaId;
  try {
    const area = await json(cookie, '/areas', 'POST', { name: `Direct Area ${Date.now()}` }, 201);
    areaId = area.area.id;
    const initial = await json(cookie, `/areas/${areaId}/cultivation`);
    assert.equal(initial.cropProfile, null);
    assert.ok(initial.defaultSectionId);
    const directory = await json(cookie, `/sections?areaId=${areaId}`);
    assert.equal(directory.sections.length, 1);
    assert.equal(directory.sections[0].is_area_default, true);
    await json(cookie, '/nodes/register', 'POST', { devEui, areaId }, 201);
    await json(cookie, `/nodes/${devEui}`, 'PATCH', { installationHeightCm: 175 });
    let node = (await json(cookie, '/nodes')).nodes.find(item=>item.devEui===devEui);
    assert.equal(node.areaId, areaId);
    assert.equal(node.sectionId, initial.defaultSectionId);
    assert.equal(node.installationHeightCm, 175);
    const inherited = await json(cookie, '/sections', 'POST', {areaId,name:'Inheriting group'}, 201);
    const explicit = await json(cookie, '/sections', 'POST', {areaId,name:'Own profile',cropProfile:'default'}, 201);
    await json(cookie, `/areas/${areaId}/cultivation`, 'PATCH', {cropProfile:'default'});
    let groups = (await json(cookie, `/sections?areaId=${areaId}`)).sections;
    assert.equal(groups.find(group=>group.id===inherited.section.id).crop_profile, 'default');
    await json(cookie, `/areas/${areaId}/cultivation`, 'PATCH', {cropProfile:null});
    groups = (await json(cookie, `/sections?areaId=${areaId}`)).sections;
    assert.equal(groups.find(group=>group.id===inherited.section.id).crop_profile, null);
    assert.equal(groups.find(group=>group.id===explicit.section.id).crop_profile, 'default');
    await json(cookie, `/nodes/${devEui}`, 'PATCH', {areaId,sectionId:inherited.section.id});
    await json(cookie, `/nodes/${devEui}`, 'PATCH', {areaId,sectionId:null});
    node = (await json(cookie, '/nodes')).nodes.find(item=>item.devEui===devEui);
    assert.equal(node.sectionId, initial.defaultSectionId);
    assert.equal(node.installationHeightCm, 175);
    assert.equal((await request(cookie, `/sections/${initial.defaultSectionId}`, 'DELETE')).status, 409);
  } finally {
    await request(cookie, `/nodes/${devEui}`, 'DELETE');
    if(areaId)await request(cookie, `/areas/${areaId}`, 'DELETE');
  }
});
