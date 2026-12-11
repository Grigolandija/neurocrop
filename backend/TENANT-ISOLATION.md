# Tenant isolation

Every customer-owned row is addressed through the organization stored in the authenticated database session. Client-provided organization IDs are not accepted as authorization context.

## Route contract

- Collection routes return only rows belonging to `req.user.organizationId`.
- Object routes verify both the resource identifier and `organization_id`.
- A foreign object identifier is hidden as `404`; a foreign collection filter returns an empty collection.
- Measurement reads first resolve a Section or Node inside the active organization, then query telemetry through the resulting DevEUI list.
- Platform routes are the only cross-organization routes and require platform-admin or super-admin middleware.

## Automated checks

Run the local contract and unit suite:

```sh
npm test
```

Run the integration suite against a test API seeded with
`node scripts/seed-ci-tenants.mjs`. Use a disposable database.
The workflow is also configured in GitHub Actions.

```sh
RUN_API_INTEGRATION=true \
TENANT_TEST_BASE_URL=http://127.0.0.1:3100 \
TENANT_A_EMAIL=tenant-a@ci.neurocrop.test \
TENANT_A_PASSWORD="$TENANT_TEST_PASSWORD" \
TENANT_B_EMAIL=tenant-b@ci.neurocrop.test \
TENANT_B_PASSWORD="$TENANT_TEST_PASSWORD" \
TENANT_VIEWER_EMAIL=tenant-viewer@ci.neurocrop.test \
TENANT_VIEWER_PASSWORD="$TENANT_TEST_PASSWORD" \
TENANT_SWITCH_EMAIL=tenant-switch@ci.neurocrop.test \
TENANT_SWITCH_PASSWORD="$TENANT_TEST_PASSWORD" \
npm run test:tenant
```

The suite checks reads and exports against the active farm, denial of writes
from a viewer, denial of switching to a farm without membership, and role
changes on switching from an owned farm to one where the account is a viewer.
The HTTP scenarios use local session cookies. Clerk identity mapping has
separate unit tests.
