import { hashUserPassword } from '../auth-users.js';
import { DEFAULT_CROP_PROFILE_METRICS } from '../crop-profile-defaults.js';
import { closePool, query } from '../db.js';

const password = process.env.TENANT_TEST_PASSWORD || 'NeuroCrop-CI-Password-2026';
const passwordHash = hashUserPassword(password);

const tenants = [
  { suffix: 'a', email: 'tenant-a@ci.neurocrop.test', devEui: '00000000000000a1' },
  { suffix: 'b', email: 'tenant-b@ci.neurocrop.test', devEui: '00000000000000b1' },
  { suffix: 'empty', email: 'tenant-empty@ci.neurocrop.test', empty: true },
  { suffix: 'authoring', email: 'tenant-authoring@ci.neurocrop.test', empty: true, devEui: '00000000000000c1' },
  { suffix: 'large', email: 'tenant-large@ci.neurocrop.test', large: true }
];

async function seedFarmPlan(organizationId,userId,areaId,name){
  const plan={version:2,name:'CI Farm',dimensions:{widthM:50,lengthM:34},areas:[{id:areaId,name,kind:'room',height:3,polygon:[{xM:1,yM:1},{xM:9,yM:1},{xM:9,yM:6},{xM:1,yM:6}]}]};
  await query(`INSERT INTO farm_plans (organization_id,plan_data,revision,updated_by) VALUES ($1,$2::jsonb,1,$3)
    ON CONFLICT (organization_id) DO UPDATE SET plan_data=EXCLUDED.plan_data,revision=farm_plans.revision+1,updated_by=EXCLUDED.updated_by`,[organizationId,JSON.stringify(plan),userId]);
  await query('DELETE FROM farm_plan_area_links WHERE organization_id=$1',[organizationId]);
  await query('INSERT INTO farm_plan_area_links (organization_id,zone_id,area_id) VALUES ($1,$2,$2)',[organizationId,areaId]);
}

for (const tenant of tenants) {
  const organizationId = `org-ci-${tenant.suffix}`;
  const userId = `user-ci-${tenant.suffix}`;
  const areaId = `area-ci-${tenant.suffix}`;
  const sectionId = `section-ci-${tenant.suffix}`;

  await query(
    `INSERT INTO organizations (id, name) VALUES ($1, $2)
     ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, status='active'`,
    [organizationId, `CI Tenant ${tenant.suffix.toUpperCase()}`]
  );
  await query(
    `INSERT INTO users (id, email, display_name, password_hash, is_active)
     VALUES ($1, $2, $3, $4, true)
     ON CONFLICT (id) DO UPDATE SET email=EXCLUDED.email, password_hash=EXCLUDED.password_hash, is_active=true`,
    [userId, tenant.email, `CI User ${tenant.suffix.toUpperCase()}`, passwordHash]
  );
  await query(
    `INSERT INTO organization_memberships (organization_id, user_id, role)
     VALUES ($1, $2, 'owner')
     ON CONFLICT (organization_id, user_id) DO UPDATE SET role='owner'`,
    [organizationId, userId]
  );
  if (tenant.empty) {
    if (tenant.devEui) {
      await query(`INSERT INTO nodes (dev_eui,organization_id,name,last_seen) VALUES ($1,$2,'CI Authoring Node',now())
        ON CONFLICT (dev_eui) DO UPDATE SET organization_id=EXCLUDED.organization_id,area_id=NULL,section_id=NULL,last_seen=now()`,[tenant.devEui,organizationId]);
      await query(`INSERT INTO measurements (time,received_at,dev_eui,temperature,humidity,battery_percent,raw_object)
        VALUES (now(),now(),$1,22,60,90,$2::jsonb)`,[tenant.devEui,JSON.stringify({sensors:{sht45:{present:true}}})]);
    }
    continue;
  }
  if (tenant.large) {
    for (let index = 1; index <= 101; index += 1) {
      await query(
        `INSERT INTO areas (id, organization_id, name) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET organization_id=EXCLUDED.organization_id, name=EXCLUDED.name`,
        [`area-ci-large-${index}`, organizationId, `Scale Area ${String(index).padStart(3, '0')}`]
      );
    }
    await seedFarmPlan(organizationId,userId,'area-ci-large-1','Scale Area 001');
    continue;
  }

  await query(
    `INSERT INTO crop_profiles (organization_id, id, name, hero_name, metrics)
     VALUES ($1, 'default', 'Default', 'Default', $2::jsonb)
     ON CONFLICT (organization_id, id) DO UPDATE SET metrics=EXCLUDED.metrics`,
    [organizationId, JSON.stringify(DEFAULT_CROP_PROFILE_METRICS)]
  );
  await query(
    `INSERT INTO areas (id, organization_id, name) VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET organization_id=EXCLUDED.organization_id, name=EXCLUDED.name`,
    [areaId, organizationId, `CI Area ${tenant.suffix.toUpperCase()}`]
  );
  await seedFarmPlan(organizationId,userId,areaId,`CI Area ${tenant.suffix.toUpperCase()}`);
  await query(
    `INSERT INTO sections (id, organization_id, area_id, name, crop_profile)
     VALUES ($1, $2, $3, $4, 'default')
     ON CONFLICT (id) DO UPDATE SET organization_id=EXCLUDED.organization_id, area_id=EXCLUDED.area_id`,
    [sectionId, organizationId, areaId, `CI Section ${tenant.suffix.toUpperCase()}`]
  );
  await query(
    `INSERT INTO nodes (dev_eui, organization_id, area_id, section_id, name, last_seen)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (dev_eui) DO UPDATE
       SET organization_id=EXCLUDED.organization_id, area_id=EXCLUDED.area_id,
           section_id=EXCLUDED.section_id, name=EXCLUDED.name`,
    [tenant.devEui, organizationId, areaId, sectionId, `CI Node ${tenant.suffix.toUpperCase()}`]
  );
  await query(
    `INSERT INTO measurements (
       time, received_at, dev_eui, temperature, humidity, battery_percent, raw_object
     ) VALUES (now(), now(), $1, 22, 60, 90, $2::jsonb)`,
    [tenant.devEui, JSON.stringify({ sensors: { sht45: { present: true } } })]
  );
}

// Separate the single-farm viewer from the account whose role changes by farm.
await query(
  `INSERT INTO users (id, email, display_name, password_hash, is_active)
   VALUES ('user-ci-viewer', 'tenant-viewer@ci.neurocrop.test', 'CI Viewer', $1, true),
          ('user-ci-switch', 'tenant-switch@ci.neurocrop.test', 'CI Shared Member', $1, true)
   ON CONFLICT (id) DO UPDATE SET password_hash=EXCLUDED.password_hash, is_active=true`,
  [passwordHash]
);
await query(
  `INSERT INTO organization_memberships (organization_id, user_id, role)
   VALUES ('org-ci-a', 'user-ci-viewer', 'viewer'),
          ('org-ci-a', 'user-ci-switch', 'owner'), ('org-ci-b', 'user-ci-switch', 'viewer')
   ON CONFLICT (organization_id, user_id) DO UPDATE SET role=EXCLUDED.role`
);

console.log('CI tenant fixtures ready.');
await closePool();
