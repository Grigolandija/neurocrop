import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { calcAbsoluteHumidity, calcDewPoint, calcVPD } from '../calculations.js';
import { meanValue } from '../statistics.js';
import { getAllowedOrigins, getSessionCookieOptions, getTrustProxyHops, publicError } from '../config.js';
import { buildCurrentMetricEvaluations, buildScoreFromMetricValues, buildScoreRules, buildSectionDashboardState, evaluateMetricValue, statusFromMeasurementTime } from '../score.js';
import { validateCropProfileMetrics } from '../validation.js';
import { createMemoryRateLimiter } from '../rate-limit.js';
import { METRIC_TO_COLUMN } from '../metrics.js';
import { buildNodeHealth, expectedUplinkIntervalSec, gatewayAssociationStatus, normalizeErrorCounters, normalizeErrorFlags } from '../node-health.js';
import { advanceUptimeState } from '../../scripts/uptime-state.mjs';
import {
  buildTodayActions,
  evaluateActionOutcome,
  getActionVerificationPolicy,
  isActionFeedbackTransitionAllowed
} from '../today-actions.js';
import { AGRONOMIC_INTERACTION_RULES } from '../agronomic-rules.js';
import { invitationState } from '../invitation-state.js';
import {
  compactTelemetryMetadata,
  normalizeSoilEcDepths,
  normalizeTelemetryBoolean,
  normalizeTelemetryNumber,
  normalizeTelemetryTimestamp,
  normalizeTelemetryValue,
  redactConnectionUrl
} from '../telemetry-values.js';
import {
  getMeasurementRetentionDays,
  getMeasurementRollupRetention,
  getDiagnosticHistoryRetentionDays,
  runMeasurementRetention
} from '../measurement-retention.js';
import {
  measurementRollupAverageSql,
  measurementRollupResolution
} from '../measurement-rollups.js';
import { hashUserPassword, MAX_PASSWORD_LENGTH, sessionCookieClearOptions, sessionCookieOptions, verifyUserPassword } from '../auth-users.js';
import { sendInvitationEmail, sendPasswordResetEmail } from '../email.js';
import { hashPasswordResetToken, passwordResetUrl } from '../password-reset-routes.js';
import { simulateAgronomicScenario } from '../agronomic-simulator.js';
import { buildCanonicalAlerts, buildCanonicalAlertState, canonicalAlertContext } from '../alert-lifecycle.js';
import { DEFAULT_CROP_PROFILE_METRICS } from '../crop-profile-defaults.js';
import {
  buildCropRisks,
  buildUniformityRisks,
  uniformityLimits,
  UNIFORMITY_CRITICAL_PERSISTENCE_MINUTES,
  UNIFORMITY_WARNING_PERSISTENCE_MINUTES
} from '../crop-risk.js';

test('production CORS defaults never trust localhost', () => {
  assert.deepEqual(getAllowedOrigins({}), ['https://neurocrop.lt', 'https://www.neurocrop.lt']);
  assert.equal(getAllowedOrigins({ ALLOW_LOCAL_DEV_ORIGINS: 'true' }).includes('http://localhost:4173'), true);
  assert.deepEqual(getAllowedOrigins({}), ['https://neurocrop.lt', 'https://www.neurocrop.lt']);
});

test('trusted proxy hops are explicit and validated', () => {
  assert.equal(getTrustProxyHops({}), 0);
  assert.equal(getTrustProxyHops({ TRUST_PROXY_HOPS: '1' }), 1);
  assert.throws(() => getTrustProxyHops({ TRUST_PROXY_HOPS: 'all' }), /integer between 0 and 10/);
});

test('production API stays private behind the shared Caddy network', () => {
  const compose = fs.readFileSync(new URL('../../deploy/production.compose.yml', import.meta.url), 'utf8');
  assert.equal(/^\s*ports:/m.test(compose), false);
  assert.match(compose, /external:\s+true/);
  assert.match(compose, /name:\s+chirpstack_default/);
  assert.match(compose, /TRUST_PROXY_HOPS:\s+"1"/);
  assert.match(compose, /CHIRPSTACK_TENANT_ID:\s+\$\{CHIRPSTACK_TENANT_ID:\?Set CHIRPSTACK_TENANT_ID\}/);
  assert.match(compose, /neurocrop-ingest:[\s\S]*?command: \["node", "ingest\.js"\]/);
  assert.match(compose, /neurocrop-ingest:[\s\S]*?test: \["CMD", "node", "ingest-healthcheck\.js"\]/);
  assert.match(compose, /gateway_factory_key:[\s\S]*?file: \/opt\/neurocrop-backend\/\.gateway_factory_key/);
  assert.match(compose, /gateway_device_token_secret:[\s\S]*?file: \/opt\/neurocrop-backend\/\.gateway_device_token_secret/);
  assert.match(compose, /gateway_mqtt_server:[\s\S]*?file: \/opt\/neurocrop-backend\/\.gateway_mqtt_server/);
  assert.match(compose, /gateway_mqtt_username:[\s\S]*?file: \/opt\/neurocrop-backend\/\.gateway_mqtt_username/);
  assert.match(compose, /gateway_mqtt_password:[\s\S]*?file: \/opt\/neurocrop-backend\/\.gateway_mqtt_password/);
  assert.match(compose, /neurocrop-api:[\s\S]*?secrets:[\s\S]*?- gateway_factory_key[\s\S]*?- gateway_device_token_secret[\s\S]*?- gateway_mqtt_server[\s\S]*?- gateway_mqtt_username[\s\S]*?- gateway_mqtt_password/);
  assert.doesNotMatch(compose, /session_secret/);
});

test('ChirpStack REST requests use its gRPC metadata authorization header', () => {
  const api = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  assert.match(api, /'Grpc-Metadata-Authorization': `Bearer \$\{cfg\.token\}`/);
});

test('production deployment waits for API and ingest processes', () => {
  const deploy = fs.readFileSync(new URL('../../deploy/deploy.sh', import.meta.url), 'utf8');
  const stagingUpdate = fs.readFileSync(new URL('../../deploy/update-staging-from-ci.sh', import.meta.url), 'utf8');
  assert.match(deploy, /docker inspect[\s\S]*neurocrop-ingest/);
  assert.match(deploy, /test "\$ingest_health" = healthy/);
  assert.match(deploy, /run --rm --no-deps "\$api_service" node migrate\.js/);
  assert.match(stagingUpdate, /run --rm --no-deps neurocrop-api-staging node migrate\.js/);
  assert.match(deploy, /docker builder prune --all --force --filter until=24h/);
  assert.match(deploy, /docker image prune --force --filter until=24h/);
  assert.ok(deploy.indexOf('test "$ingest_health" = healthy') < deploy.lastIndexOf('prune_stale_build_cache'));
});

test('ingest health follows a fresh MQTT readiness heartbeat', () => {
  const ingest = fs.readFileSync(new URL('../ingest.js', import.meta.url), 'utf8');
  const healthcheck = fs.readFileSync(new URL('../ingest-healthcheck.js', import.meta.url), 'utf8');
  assert.match(ingest, /client\.on\('connect',[\s\S]*markReady\(\)/);
  assert.match(ingest, /client\.on\('offline', clearReady\)/);
  assert.match(ingest, /client\.on\('close', clearReady\)/);
  assert.match(healthcheck, /ageMs > maxAgeMs/);
});

test('GitHub deployment key is limited to immutable NeuroCrop releases', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');
  const gateway = fs.readFileSync(new URL('../../deploy/github-actions-deploy.sh', import.meta.url), 'utf8');
  assert.doesNotMatch(workflow, /\bscp\b/);
  assert.match(workflow, /"\$\{\{ inputs\.environment \}\}:\$\{GITHUB_SHA\}"/);
  assert.match(gateway, /test "\$\{#sha\}" -ne 40/);
  assert.match(gateway, /\*\[!0-9a-f\]\*/);
  assert.match(gateway, /exec \/opt\/neurocrop-deploy\/deploy\.sh/);
});

test('production frontend sends baseline browser security headers', () => {
  const nginx = fs.readFileSync(new URL('../../deploy/nginx.conf.template', import.meta.url), 'utf8');
  assert.match(nginx, /X-Content-Type-Options "nosniff"/);
  assert.match(nginx, /X-Frame-Options "SAMEORIGIN"/);
  assert.match(nginx, /Referrer-Policy "strict-origin-when-cross-origin"/);
  assert.match(nginx, /Permissions-Policy "camera=\(\), microphone=\(\), geolocation=\(\)"/);
  assert.match(nginx, /max-age=31536000, immutable/);
});

test('telemetry values reject malformed numbers and poisoned timestamps', () => {
  assert.equal(normalizeTelemetryNumber('23.5'), 23.5);
  assert.equal(normalizeTelemetryNumber('not-a-number'), null);
  assert.equal(normalizeTelemetryNumber(true), null);
  assert.equal(normalizeTelemetryNumber({ value: 23.5 }), null);
  assert.equal(normalizeTelemetryBoolean('false'), false);
  assert.equal(normalizeTelemetryBoolean('1'), true);
  assert.equal(normalizeTelemetryBoolean('yes'), null);

  const now = new Date('2026-07-22T12:00:00Z');
  assert.equal(normalizeTelemetryTimestamp('2026-07-22T11:59:00Z', now).toISOString(), '2026-07-22T11:59:00.000Z');
  assert.equal(normalizeTelemetryTimestamp('invalid', now), null);
  assert.equal(normalizeTelemetryTimestamp('2099-01-01T00:00:00Z', now), null);
});

test('telemetry values reject physically impossible sensor and radio values', () => {
  assert.equal(normalizeTelemetryValue('temperature', 25.4), 25.4);
  assert.equal(normalizeTelemetryValue('humidity', 100), 100);
  assert.equal(normalizeTelemetryValue('humidity', 140), null);
  assert.equal(normalizeTelemetryValue('co2', -1), null);
  assert.equal(normalizeTelemetryValue('ph', 4), 4);
  assert.equal(normalizeTelemetryValue('ph', 99), null);
  assert.equal(normalizeTelemetryValue('battery_percent', 101), null);
  assert.equal(normalizeTelemetryValue('spreading_factor', 13), null);
  assert.equal(normalizeTelemetryValue('unknown_metric', 12), null);
});

test('soil EC depth profiles accept arrays, keyed objects and probe field names', () => {
  assert.deepEqual(normalizeSoilEcDepths({
    soil_ec_depths: [
      { depth_cm: 30, value: 2.1 },
      { depthCm: 10, value: 1.2 },
      { depthCm: -5, value: 1.1 }
    ]
  }), [{ depthCm: 10, value: 1.2 }, { depthCm: 30, value: 2.1 }]);
  assert.deepEqual(normalizeSoilEcDepths({ soil_ec_by_depth: { '10cm': 1.1, 20: 1.6 } }),
    [{ depthCm: 10, value: 1.1 }, { depthCm: 20, value: 1.6 }]);
  assert.deepEqual(normalizeSoilEcDepths({ soil_ec_10cm: 1.3, soil_ec_30_cm: 2.2 }),
    [{ depthCm: 10, value: 1.3 }, { depthCm: 30, value: 2.2 }]);
});

test('connection URLs are safe to write to operational logs', () => {
  const safe = redactConnectionUrl('mqtts://sensor-user:super-secret@broker.example:8883/uplinks');
  assert.equal(safe, 'mqtts://broker.example:8883/uplinks');
  assert.doesNotMatch(safe, /sensor-user|super-secret/);
  assert.equal(redactConnectionUrl('not a URL'), '[invalid URL]');

  const source = fs.readFileSync(new URL('../ingest.js', import.meta.url), 'utf8');
  assert.match(source, /redactConnectionUrl\(MQTT_URL\)/);
  assert.doesNotMatch(source, /temp=\$\{obj\.temperature/);
});

test('historical telemetry stores only metadata required by product queries', () => {
  assert.deepEqual(
    compactTelemetryMetadata({
      temperature: 23.4,
      humidity: 66,
      firmware_version: '2.1.5',
      expected_uplink_interval_s: 600,
      sensors: {
        sht45: { present: true, fresh: true, raw: 123 },
        scd41: { present: false, fresh: false }
      },
      unused_debug_payload: { oversized: true }
    }, { last_tx_failed: false }),
    {
      firmware_version: '2.1.5',
      expected_uplink_interval_s: 600,
      sensors: {
        sht45: { present: true, fresh: true },
        scd41: { present: false, fresh: false }
      },
      error_flags: { last_tx_failed: false }
    }
  );
});

test('measurement retention is bounded, batched and protected by an advisory lock', async () => {
  assert.equal(getMeasurementRetentionDays({}), 35);
  assert.equal(getDiagnosticHistoryRetentionDays({}), 365);
  assert.throws(() => getDiagnosticHistoryRetentionDays({ DIAGNOSTIC_HISTORY_RETENTION_DAYS: '30' }), /between 93 and 3650/);
  assert.equal(getMeasurementRetentionDays({ MEASUREMENT_RETENTION_DAYS: '60' }), 60);
  assert.deepEqual(getMeasurementRollupRetention({}), { 10: 93, 60: 1095 });
  assert.deepEqual(getMeasurementRollupRetention({
    MEASUREMENT_ROLLUP_10M_RETENTION_DAYS: '120',
    MEASUREMENT_ROLLUP_60M_RETENTION_DAYS: '1460'
  }), { 10: 120, 60: 1460 });
  assert.throws(
    () => getMeasurementRetentionDays({ MEASUREMENT_RETENTION_DAYS: '14' }),
    /between 31 and 365/
  );
  assert.throws(
    () => getMeasurementRollupRetention({ MEASUREMENT_ROLLUP_10M_RETENTION_DAYS: '14' }),
    /between 31 and 3650/
  );

  const calls = [];
  let deleteCall = 0;
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
      if (sql.includes('DELETE FROM measurements')) {
        deleteCall += 1;
        return { rows: [], rowCount: deleteCall === 1 ? 2 : 1 };
      }
      return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
    },
    release() {
      calls.push({ sql: 'release', params: [] });
    }
  };

  const result = await runMeasurementRetention(
    { connect: async () => client },
    { retentionDays: 35, batchSize: 2, maxBatches: 5, now: '2026-07-24T12:00:00.000Z' }
  );

  assert.equal(result.deleted, 3);
  assert.equal(result.rollupsDeleted, 2);
  assert.equal(result.cutoff.toISOString(), '2026-06-19T12:00:00.000Z');
  assert.equal(calls.filter((call) => call.sql.includes('DELETE FROM measurements')).length, 2);
  assert.equal(calls.filter((call) => call.sql.includes('DELETE FROM measurement_rollups')).length, 2);
  assert.equal(calls.some((call) => call.sql === 'ANALYZE measurements'), false);
  assert.equal(calls.some((call) => call.sql === 'ANALYZE measurement_rollups'), false);
  assert.equal(calls.at(-1).sql, 'release');
});

test('measurement rollups select the smallest supported stored resolution', () => {
  assert.equal(measurementRollupResolution(5), null);
  assert.equal(measurementRollupResolution(10), 10);
  assert.equal(measurementRollupResolution(60), 60);
  assert.equal(measurementRollupResolution(240), 60);
  assert.equal(measurementRollupAverageSql('airTemp'), 'rollup.temperature_sum / NULLIF(rollup.temperature_count, 0)');
  assert.equal(measurementRollupAverageSql('unknown'), null);
});

test('Trends Section history uses an equally weighted Node average', () => {
  const apiSource = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const rollupSource = fs.readFileSync(new URL('../measurement-rollups.js', import.meta.url), 'utf8');
  assert.match(apiSource, /WITH node_values AS \([\s\S]*GROUP BY observed_at, dev_eui[\s\S]*SELECT observed_at, AVG\(value\) AS value/);
  assert.match(apiSource, /section_average/);
  assert.doesNotMatch(apiSource, /section_median/);
  assert.match(apiSource, /aggregateHistoryDevEuis\(historyScope, metric\)/);
  assert.match(apiSource, /getTelemetryEvents\(historyScope\.allDevEuis/);
  assert.match(rollupSource, /sectionAggregation[\s\S]*AVG\(\$\{nodeValue\}\)/);
  assert.match(apiSource, /coveredBucketMinutes = Math\.max\(0,/);
  assert.match(apiSource, /expectedMinutes = \(to\.getTime\(\) - from\.getTime\(\)\) \/ 60_000/);
});

test('measurement presence remains compatible with older firmware without converting null to zero', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  assert.match(source, /normalizeTelemetryBoolean\(measurement\?\.raw_object\?\.sensors/);
  assert.match(source, /normalizeTelemetryNumber\(measurementMetricValue\(measurement, metric\)\) !== null/);
  const metrics = fs.readFileSync(new URL('../metrics.js', import.meta.url), 'utf8');
  assert.match(metrics, /IS NULL OR lower\([^\n]+\) IN \('true', '1'\)/);
  assert.match(source, /const numericValue = normalizeTelemetryNumber\(value\);\n\s+if \(numericValue === null\) return;/);
  assert.doesNotMatch(source, /if \(!Number\.isFinite\(Number\(value\)\)\) return;/);
});

test('successful invitation delivery tolerates a non-JSON provider response', async () => {
  const originalKey = process.env.RESEND_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.RESEND_API_KEY = 'test-key';
  globalThis.fetch = async () => ({ ok: true, text: async () => 'accepted' });

  try {
    const result = await sendInvitationEmail({
      to: 'grower@example.com',
      organizationName: 'Test farm',
      role: 'grower',
      inviteUrl: 'https://neurocrop.lt/invite/test'
    });
    assert.deepEqual(result, { sent: true, response: 'accepted' });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalKey;
  }
});

test('password reset tokens are hashed and links use the configured application URL', () => {
  const token = 'private-reset-token';
  assert.equal(hashPasswordResetToken(token), '4b893dee086a30bec9318e0c8b0dee3477e84171b752bbcbf77d7ace4edaeaa4');
  assert.equal(
    passwordResetUrl(token, { APP_BASE_URL: 'https://customer.example/' }),
    'https://customer.example/reset-password?token=private-reset-token'
  );
});

test('password reset email contains a single-use expiry notice without exposing provider configuration', async () => {
  const originalKey = process.env.RESEND_API_KEY;
  const originalFetch = globalThis.fetch;
  let requestBody;
  process.env.RESEND_API_KEY = 'test-key';
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return { ok: true, text: async () => '{"id":"mail-1"}' };
  };

  try {
    const result = await sendPasswordResetEmail({
      to: 'grower@example.com',
      displayName: 'Test Grower',
      resetUrl: 'https://neurocrop.lt/reset-password?token=secret',
      expiresInMinutes: 60
    });
    assert.equal(result.sent, true);
    assert.deepEqual(requestBody.to, ['grower@example.com']);
    assert.match(requestBody.subject, /Password reset/);
    assert.match(requestBody.text, /expires in 60 minutes/);
    assert.match(requestBody.html, /reset-password\?token=secret/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalKey;
  }
});

test('password reset routes prevent account enumeration and revoke existing sessions', () => {
  const source = fs.readFileSync(new URL('../password-reset-routes.js', import.meta.url), 'utf8');
  assert.match(source, /GENERIC_REQUEST_MESSAGE/);
  assert.match(source, /requestIpLimiter\.isLimited/);
  assert.match(source, /requestEmailLimiter\.isLimited/);
  assert.match(source, /p\.used_at IS NULL/);
  assert.match(source, /p\.expires_at > now\(\)/);
  assert.match(source, /UPDATE auth_sessions SET revoked_at=COALESCE\(revoked_at, now\(\)\)/);
  assert.doesNotMatch(source, /res\.json\(\{[^}]*emailExists/);
});

test('production uptime confirms failures and cannot let notification errors mask the probe', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/uptime.yml', import.meta.url), 'utf8');
  assert.match(workflow, /push:[\s\S]*?paths:[\s\S]*?- \.github\/workflows\/uptime\.yml/);
  assert.equal((workflow.match(/for attempt in 1 2 3;/g) || []).length, 1);
  assert.equal((workflow.match(/for attempt in 1 2 3 4 5;/g) || []).length, 1);
  assert.match(workflow, /test "\$attempt" = 3 \|\| sleep 10/);
  assert.match(workflow, /test "\$attempt" = 5 \|\| sleep 15/);
  assert.match(workflow, /cron: "7,22,37,52 \* \* \* \*"/);
  assert.match(workflow, /--header 'Accept: text\/html,application\/xhtml\+xml'/);
  assert.match(workflow, /--user-agent 'Mozilla\/5\.0 \(compatible; NeuroCrop-Uptime\/1\.0;/);
  assert.match(workflow, /jq -e '\.status == "ok"'/);
  assert.match(workflow, /https:\/\/neurocrop\.lt\//);
  assert.match(workflow, /--write-out '%\{http_code\} %\{content_type\}'/);
  assert.match(workflow, /\[\[ "\$status" =~ \^2\[0-9\]\[0-9\]\$ \]\]/);
  assert.match(workflow, /\[\[ "\$content_type" == text\/html\* \]\]/);
  assert.match(workflow, /test -s \/tmp\/neurocrop-frontend\.html/);
  assert.doesNotMatch(workflow, /<title>NeuroCrop Control Center<\/title>/);
  assert.match(workflow, /id: frontend/);
  assert.match(workflow, /name: Send availability transition email\n\s+if:[\s\S]*?continue-on-error: true/);
  assert.match(workflow, /actions\/cache\/restore@v5/);
  assert.match(workflow, /actions\/cache\/save@v5/);
  assert.match(workflow, /Platform operational again/);
  assert.match(workflow, /name: Fail confirmed outage/);
  assert.match(workflow, /API=\$API_OUTCOME frontend=\$FRONTEND_OUTCOME/);
});

test('production uptime state emits one outage and one recovery transition', () => {
  const startedAt = '2026-08-03T02:25:00.000Z';
  const failed = advanceUptimeState(null, 'outage', startedAt);
  assert.equal(failed.result.transition, 'outage');
  assert.equal(failed.state.outageStartedAt, startedAt);

  const stillFailed = advanceUptimeState(failed.state, 'outage', '2026-08-03T02:30:00.000Z');
  assert.equal(stillFailed.result.transition, 'none');
  assert.equal(stillFailed.state.outageStartedAt, startedAt);

  const recovered = advanceUptimeState(stillFailed.state, 'healthy', '2026-08-03T02:32:30.000Z');
  assert.equal(recovered.result.transition, 'recovery');
  assert.equal(recovered.result.durationSeconds, 450);

  const staysHealthy = advanceUptimeState(recovered.state, 'healthy', '2026-08-03T02:40:00.000Z');
  assert.equal(staysHealthy.result.transition, 'none');
});

test('platform monitor does not treat customer node availability as a VPS outage', () => {
  const monitor = fs.readFileSync(new URL('../scripts/monitor-platform.sh', import.meta.url), 'utf8');
  assert.doesNotMatch(monitor, /NODE_STALE_MINUTES|FROM nodes|assigned node/);
});

test('session cookies default to secure SameSite=Lax', () => {
  assert.deepEqual(getSessionCookieOptions({}), { httpOnly: true, secure: true, sameSite: 'lax' });
  assert.throws(
    () => getSessionCookieOptions({ SESSION_SAME_SITE: 'none', SESSION_COOKIE_SECURE: 'false' }),
    /requires a secure/
  );
});

test('logout cookie options expire the cookie instead of extending it', () => {
  const { maxAge, ...expectedClearOptions } = sessionCookieOptions();
  assert.equal(maxAge > 0, true);
  assert.deepEqual(sessionCookieClearOptions(), expectedClearOptions);
  assert.equal('maxAge' in sessionCookieClearOptions(), false);
});

test('password hashing rejects pathological input before running scrypt', () => {
  const password = 'correct horse battery staple';
  const hash = hashUserPassword(password);
  assert.equal(verifyUserPassword(password, hash), true);
  assert.equal(verifyUserPassword('wrong password', hash), false);
  assert.equal(verifyUserPassword('x'.repeat(MAX_PASSWORD_LENGTH + 1), hash), false);
  assert.throws(
    () => hashUserPassword('x'.repeat(MAX_PASSWORD_LENGTH + 1)),
    /at most 1024 characters/
  );
});

test('login has both account and IP rate limits and logout uses clear-only cookie options', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  assert.match(source, /authIpLimiter\.isLimited\(ipAttemptKey\)/);
  assert.match(source, /authIpLimiter\.record\(ipAttemptKey\)/);
  assert.match(source, /dummyLoginPasswordHash/);
  assert.match(source, /clearCookie\('neurocrop_session', sessionCookieClearOptions\(\)\)/);
});

test('invitation acceptance is rate limited before reserving a database connection', () => {
  const source = fs.readFileSync(new URL('../team-routes.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.post('/auth/accept-invite'");
  const route = source.slice(routeStart);
  assert.ok(routeStart >= 0);
  assert.match(route, /invitationAcceptanceLimiter\.isLimited\(attemptKey\)/);
  assert.ok(route.indexOf('invitationAcceptanceLimiter.isLimited(attemptKey)') < route.indexOf('client = await pool.connect()'));
});

test('invitation creation serializes duplicate checks and does not expose provider errors', () => {
  const teamSource = fs.readFileSync(new URL('../team-routes.js', import.meta.url), 'utf8');
  const routeStart = teamSource.indexOf("app.post('/invitations'");
  const route = teamSource.slice(routeStart, teamSource.indexOf("app.delete('/invitations/", routeStart));
  assert.match(route, /pg_advisory_xact_lock/);
  assert.ok(route.indexOf('BEGIN') < route.indexOf('activeInvitationRows'));
  assert.ok(route.indexOf("client.query('COMMIT')") < route.indexOf('sendInvitationEmail'));
  assert.match(route, /error: 'Email delivery failed'/);
  assert.doesNotMatch(route, /emailDelivery = \{ sent: false, error: error\.message \}/);

  const organizationSource = fs.readFileSync(new URL('../organization-routes.js', import.meta.url), 'utf8');
  assert.doesNotMatch(organizationSource, /emailDelivery = \{ sent: false, error: error\.message \}/);
});

test('database connection acquisition stays inside route error boundaries', () => {
  for (const filename of ['api.js', 'team-routes.js', 'organization-routes.js']) {
    const source = fs.readFileSync(new URL(`../${filename}`, import.meta.url), 'utf8');
    assert.equal(/const client = await pool\.connect\(\)/.test(source), false, `${filename} acquires an unguarded client`);
  }

  const api = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  for (const routeName of ["/readings/latest", "/readings/latest-batch", "/history", "/exports/measurements.csv", "/nodes/register"]) {
    const routeStart = api.indexOf(`app.get('${routeName}'`) >= 0
      ? api.indexOf(`app.get('${routeName}'`)
      : api.indexOf(`app.post('${routeName}'`);
    const nextRouteStart = api.indexOf('\napp.', routeStart + 1);
    const route = api.slice(routeStart, nextRouteStart >= 0 ? nextRouteStart : undefined);
    const databaseCall = routeName === '/readings/latest'
      ? 'buildLatestReadings'
      : routeName === '/readings/latest-batch'
        ? 'mapLatestReadings'
        : routeName === '/nodes/register'
          ? 'resolveNodeAssignment'
        : 'getSectionById';
    assert.ok(route.indexOf('try {') >= 0 && route.indexOf('try {') < route.indexOf(databaseCall), `${routeName} must guard its first database query`);
  }
});

test('VPD history is aggregated in PostgreSQL instead of loading every raw row into Node', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  assert.match(source, /const VPD_SQL_EXPRESSION/);
  assert.match(source, /percentile_cont\(0\.5\) WITHIN GROUP \(ORDER BY \$\{VPD_SQL_EXPRESSION\}\)/);
  assert.equal(/SELECT time, temperature, humidity\s+FROM measurements/.test(source), false);
});

test('analytics telemetry events are filtered and bounded in PostgreSQL', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const helperStart = source.indexOf('async function getTelemetryEvents');
  const helperEnd = source.indexOf("app.get('/analytics/section'", helperStart);
  const helper = source.slice(helperStart, helperEnd);

  assert.match(helper, /LAG\(time\) OVER node_window/);
  assert.match(helper, /LAG\(profile\) OVER node_window/);
  assert.match(helper, /LAG\(interval_text\) OVER node_window AS previous_interval/);
  assert.match(helper, /CASE previous_interval/);
  assert.match(helper, /WHERE mode_changed OR delivery_gap OR transmission_failed/);
  assert.match(helper, /SELECT \* FROM events ORDER BY occurred_at DESC, event_order DESC LIMIT 80/);
  assert.equal(helper.includes('SELECT time, dev_eui, profile, raw_object'), false);
});

test('measurement export can preserve every raw uplink and its reporting cadence', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.get('/exports/measurements.csv'");
  const routeEnd = source.indexOf('\nfunction nodePointContext', routeStart);
  const route = source.slice(routeStart, routeEnd);
  assert.match(route, /requestedResolution === 'raw'/);
  assert.match(route, /yield\* originalExportRows/);
  assert.match(route, /m\.profile, m\.raw_object/);
  assert.match(route, /Reporting mode/);
  assert.match(route, /Expected interval \(s\)/);
});

test('ingestion normalizes device identity, deduplicates MQTT deliveries and commits atomically', () => {
  const source = fs.readFileSync(new URL('../ingest.js', import.meta.url), 'utf8');
  assert.match(source, /String\(dev\.devEui \|\| ''\)\.trim\(\)\.toLowerCase\(\)/);
  assert.match(source, /pg_advisory_xact_lock\(hashtext\(\$1\)\)/);
  assert.match(source, /ON CONFLICT \(dev_eui, time\) DO NOTHING/);
  assert.ok(source.indexOf('await runMigrations()') < source.indexOf('mqtt.connect(MQTT_URL,'));
  assert.ok(source.indexOf("dbClient.query('BEGIN')") < source.indexOf('UPDATE nodes SET'));
  assert.ok(source.indexOf('INSERT INTO measurements') < source.lastIndexOf("dbClient.query('COMMIT')"));
  assert.ok(source.indexOf('await storeUplinkProvenance') < source.lastIndexOf("dbClient.query('COMMIT')"));
});

test('API and ingestion workers close gracefully on Docker SIGTERM', () => {
  const api = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const ingest = fs.readFileSync(new URL('../ingest.js', import.meta.url), 'utf8');
  assert.match(api, /process\.on\('SIGTERM'/);
  assert.match(api, /server\.close\(resolve\)/);
  assert.match(ingest, /process\.on\('SIGTERM'/);
  assert.match(ingest, /client\.end\(false, \{\}, resolve\)/);
});

test('server errors do not expose internal details', () => {
  assert.deepEqual(publicError(new Error('password=secret relation users')), {
    status: 500,
    code: 'INTERNAL_ERROR',
    message: 'Internal server error'
  });
  assert.equal(publicError(Object.assign(new Error('Invalid range'), { status: 400 })).message, 'Invalid range');
});

test('invitation links preserve revoked, expired and accepted states', () => {
  const now = new Date('2026-07-22T10:00:00Z');
  const pending = { expires_at: '2026-07-23T10:00:00Z', organization_status: 'active' };
  assert.equal(invitationState(pending, now), 'pending');
  assert.equal(invitationState({ ...pending, revoked_at: '2026-07-22T09:00:00Z' }, now), 'revoked');
  assert.equal(invitationState({ ...pending, accepted_at: '2026-07-22T09:00:00Z' }, now), 'accepted');
  assert.equal(invitationState({ ...pending, expires_at: '2026-07-22T09:59:59Z' }, now), 'expired');
  assert.equal(invitationState({ ...pending, organization_status: 'archived' }, now), 'unavailable');
  assert.equal(invitationState(null, now), 'invalid');
});

test('climate calculations reject impossible sensor values', () => {
  assert.equal(calcVPD(25, 50), 1.584);
  assert.equal(calcVPD(25, 101), null);
  assert.equal(calcDewPoint(25, 0), null);
  assert.equal(calcAbsoluteHumidity(-100, 50), null);
});

test('future timestamps outside clock-skew tolerance are not live', () => {
  const now = Date.parse('2026-07-12T12:00:00Z');
  assert.equal(statusFromMeasurementTime('2026-07-12T12:02:00Z', now, 300), 'live');
  assert.equal(statusFromMeasurementTime('2026-07-12T13:00:00Z', now, 300), 'offline');
});

test('node freshness stops reporting healthy after repeated missed uplinks', () => {
  const now = Date.parse('2026-07-12T12:35:00Z');
  assert.equal(statusFromMeasurementTime('2026-07-12T12:00:00Z', now, 900), 'delayed');
});

test('a fresh node payload cannot be overridden to offline by gateway management state', () => {
  const api = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  assert.match(api, /const transportStatus = measuredStatus;/);
  assert.doesNotMatch(api, /transportStatus = gatewayStatus === 'offline' \? 'offline' : measuredStatus/);
  assert.doesNotMatch(api, /FROM gateways[\s\S]*?organization_id=\$1 AND gateway_id=ANY/);
});

test('gateway association follows the fresh authenticated heartbeat', () => {
  const now = Date.parse('2026-07-12T12:05:00Z');
  const gatewayId = '0102030405060708';
  assert.equal(gatewayAssociationStatus([], [], now), 'unknown');
  assert.equal(gatewayAssociationStatus([gatewayId], [], now), 'unknown');
  assert.equal(gatewayAssociationStatus([gatewayId], [{
    gateway_id: gatewayId,
    status: 'online',
    last_seen_at: '2026-07-12T12:03:30Z'
  }], now), 'online');
  assert.equal(gatewayAssociationStatus([gatewayId], [{
    gateway_id: gatewayId,
    status: 'online',
    last_seen_at: '2026-07-12T12:00:00Z'
  }], now), 'offline');
});

test('node inventory exposes the gateways that received the latest uplink', () => {
  const api = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  assert.match(api, /FROM unnest\(n\.last_gateway_ids\) AS received\(gateway_id\)/);
  assert.match(api, /'gatewayId', received\.gateway_id/);
  assert.match(api, /receivingGateways: row\.receiving_gateways \|\| \[\]/);
});

test('node health ignores historical counters without an active fault', () => {
  const health = buildNodeHealth({
    transportStatus: 'live',
    errorFlags: { raw: 0, sensor_missing: false },
    errorCounters: { read_fail: 0, reinit: 9, tx_fail: 0 }
  });
  assert.equal(health.state, 'healthy');
  assert.equal(health.detail, 'No active device faults');
  assert.equal(health.diagnostics.counters.reinit, 0);
});

test('node health distinguishes active faults, recovery warnings and offline nodes', () => {
  const missing = buildNodeHealth({ transportStatus: 'live', errorFlags: { sensor_missing: true } });
  assert.equal(missing.state, 'fault');
  assert.equal(missing.reasons[0].code, 'sensor_missing');

  const recovered = buildNodeHealth({ transportStatus: 'live', errorFlags: { tx_timeout: true } });
  assert.equal(recovered.state, 'watch');
  assert.equal(recovered.detail, 'Transmission timeout recovery');

  const offline = buildNodeHealth({ transportStatus: 'offline', errorFlags: { sensor_missing: true } });
  assert.equal(offline.state, 'offline');
  assert.equal(offline.reasons[0].code, 'offline');

  const gatewayOffline = buildNodeHealth({ transportStatus: 'offline', gatewayStatus: 'offline' });
  assert.equal(gatewayOffline.detail, 'Last receiving gateway is offline');
  assert.equal(gatewayOffline.reasons[0].code, 'gateway_offline');

  const delayed = buildNodeHealth({ transportStatus: 'delayed' });
  assert.equal(delayed.state, 'watch');
  assert.equal(delayed.reasons[0].code, 'uplink_delayed');
});

test('node diagnostics normalize decoder values and profile intervals', () => {
  assert.deepEqual(normalizeErrorFlags({ raw: '4', tx_timeout: 'false', sensor_missing: '1' }), {
    raw: 4,
    tx_timeout: false,
    sensor_missing: true
  });
  assert.deepEqual(normalizeErrorCounters({ read_fail: 99, reinit: 8, tx_fail: -2 }, { sensor_stale: true }), {
    read_fail: 15,
    reinit: 8,
    tx_fail: 0
  });
  assert.equal(expectedUplinkIntervalSec('power-save'), 900);
  assert.equal(expectedUplinkIntervalSec('unknown'), 300);
});

test('sensor measurement contexts control Section evaluation without deleting raw readings', () => {
  const api = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const routeStart = api.indexOf("app.patch('/nodes/:devEui/sensors/:port'");
  const route = api.slice(routeStart, api.indexOf("app.post('/nodes/register'", routeStart));
  assert.match(route, /requireRole\('owner', 'admin', 'technician'\)/);
  assert.match(route, /spatialScope === 'point'/);
  assert.match(route, /useForSectionScore \|\| allowSpatialInterpolation/);
  assert.match(route, /allow_spatial_interpolation/);
  assert.match(api, /publicMeasurementContextForMetric/);
  assert.match(api, /pointDefault \? 'unconfigured' : 'representative'/);
  assert.match(api, /pointDefault \? null : 'section'/);
  assert.match(api, /pointSensors/);
  assert.match(api, /includesMeasurementInSection\(metric, source\.measurementContext\)/);
  assert.match(api, /context\.spatialScope === 'point' && context\.targetType === 'incubator'\) return false/);
  assert.match(api, /aggregateHistoryDevEuis\(historyScope, metric\)/);
  assert.match(api, /measurementContext: requestedMeasurementContext/);
  assert.match(api, /measurementForSectionEvaluation\(latestByDevEui\.get\(devEui\)/);
  assert.match(api, /config\.use_for_section_score !== false/);
});

test('profile metric validation rejects malformed and reversed bands', () => {
  assert.equal(validateCropProfileMetrics({ airTemp: { optimal: [18, 24] } }), null);
  assert.match(validateCropProfileMetrics({}, { allowEmpty: false }), /At least one metric/);
  assert.match(validateCropProfileMetrics({ airTemp: { optimal: [24, 18] } }), /increasing/);
  assert.match(validateCropProfileMetrics({ airTemp: { optimal: ['x', 24] } }), /increasing/);
  assert.match(validateCropProfileMetrics({ airTemp: { optimal: [null, 24] } }), /increasing/);
  assert.match(validateCropProfileMetrics({ airTemp: { optimal: ['', 24] } }), /increasing/);
  assert.match(validateCropProfileMetrics({ airTemp: { optimal: [false, 24] } }), /increasing/);
  assert.equal(validateCropProfileMetrics({ vpd: { optimal: [0.8, 1.2], scoreWeight: 1.5 } }), null);
  assert.match(validateCropProfileMetrics({ vpd: { optimal: [0.8, 1.2], scoreWeight: null } }), /between 0 and 3/);
  assert.match(validateCropProfileMetrics({ vpd: { optimal: [0.8, 1.2], scoreWeight: 4 } }), /between 0 and 3/);
});

test('starter crop profile contains every editable agronomic group', () => {
  assert.equal(validateCropProfileMetrics(DEFAULT_CROP_PROFILE_METRICS, { allowEmpty: false }), null);
  for (const metricId of ['airTemp', 'humidity', 'co2', 'vpd', 'leafTemp', 'soilTemp', 'soilMoisture', 'ec', 'soilEc', 'ph', 'waterTemp', 'lux']) {
    assert.ok(DEFAULT_CROP_PROFILE_METRICS[metricId], `${metricId} is missing`);
  }
});

test('profile metric validation rejects impossible targets for known sensors', () => {
  assert.match(
    validateCropProfileMetrics({ humidity: { optimal: [80, 120] } }),
    /outside supported physical limits/
  );
  assert.match(
    validateCropProfileMetrics({ ph: { optimal: [99, 100] } }),
    /outside supported physical limits/
  );
  assert.equal(
    validateCropProfileMetrics({ ph: { optimal: [5.5, 6.5], critical: [0, 14] } }),
    null
  );
  assert.equal(
    validateCropProfileMetrics({ customIndex: { optimal: [-1000, 1000] } }),
    null
  );
  assert.match(
    validateCropProfileMetrics({ co2: { optimal: [900, 1100], warning: [950, 1250], critical: [500, 1500] } }),
    /warning must contain the optimal range/
  );
  assert.match(
    validateCropProfileMetrics({ co2: { optimal: [900, 1100], warning: [750, 1250], critical: [800, 1500] } }),
    /critical must contain the warning range/
  );
});

test('lighting schedules are validated without exposing hardware assumptions', () => {
  assert.equal(validateCropProfileMetrics({ lux: { optimal: [10000, 30000], lightingSchedule: { enabled: true, start: '06:00', end: '22:00', darkThresholdLux: 100 } } }), null);
  assert.match(validateCropProfileMetrics({ lux: { optimal: [10000, 30000], lightingSchedule: { enabled: true, start: '25:00', end: '22:00' } } }), /HH:MM/);
  assert.match(validateCropProfileMetrics({ lux: { optimal: [10000, 30000], lightingSchedule: { darkThresholdLux: null } } }), /zero or greater/);
  assert.match(validateCropProfileMetrics({ lux: { optimal: [10000, 30000], lightingSchedule: { darkThresholdLux: -1 } } }), /zero or greater/);
});

test('score rules use saved profile bands and safely fall back to automatic bands', () => {
  const rules = buildScoreRules({ airTemp: { optimal: [18, 22] } });
  assert.deepEqual(rules.airTemp.warning, [16, 24]);
  assert.deepEqual(rules.airTemp.critical, [14, 26]);
  assert.equal(evaluateMetricValue('airTemp', 23, rules).state, 'warning');
  assert.equal(evaluateMetricValue('airTemp', 27, rules).state, 'critical');
  assert.equal(evaluateMetricValue('airTemp', null, rules), null);
  assert.equal(evaluateMetricValue('airTemp', false, rules), null);
  assert.deepEqual(buildScoreRules({ airTemp: { optimal: [null, 22] } }).airTemp.optimal, [22, 26]);
  const saved = buildScoreRules({ co2: {
    optimal: [900, 1100], warning: [800, 1200], critical: [600, 1400]
  } });
  assert.deepEqual(saved.co2.warning, [800, 1200]);
  assert.deepEqual(saved.co2.critical, [600, 1400]);
  assert.equal(evaluateMetricValue('co2', 700, saved).state, 'warning');
  assert.equal(evaluateMetricValue('co2', 500, saved).state, 'critical');
});

test('score crosses the optimal boundary smoothly without a warning cliff', () => {
  const profile = {
    airTemp: { optimal: [22, 26] },
    humidity: { optimal: [60, 70] },
    vpd: { optimal: [0.8, 1.2] }
  };
  const values = [1.2, 1.201, 1.21, 1.25, 1.3, 1.4];
  const scores = values.map((vpd) => buildScoreFromMetricValues({ airTemp: 24, humidity: 65, vpd }, profile).score);
  const rules = buildScoreRules(profile);

  assert.deepEqual(scores, [100, 99, 99, 99, 97, 94]);
  assert.equal(evaluateMetricValue('vpd', 1.2, rules).severity, 0);
  assert.ok(evaluateMetricValue('vpd', 1.201, rules).severity < 0.001);
  assert.ok(scores.every((score, index) => index === 0 || score <= scores[index - 1]));
});

test('severity stays continuous at warning and critical edges on both sides', () => {
  const rules = {
    vpd: {
      optimal: [0.8, 1.2], warning: [0.6, 1.4], critical: [0.4, 1.8],
      growth: true, scoreWeight: 1
    }
  };
  const severity = (value) => evaluateMetricValue('vpd', value, rules).severity;

  assert.ok(Math.abs(severity(1.4 - 1e-6) - severity(1.4 + 1e-6)) < 0.0001);
  assert.ok(Math.abs(severity(1.8 - 1e-6) - severity(1.8 + 1e-6)) < 0.0001);
  assert.ok(Math.abs(severity(0.6 - 1e-6) - severity(0.6 + 1e-6)) < 0.0001);
  assert.ok(Math.abs(severity(0.4 - 1e-6) - severity(0.4 + 1e-6)) < 0.0001);
  assert.ok(severity(2) > severity(1.8));
  assert.ok(severity(0.2) > severity(0.4));
});

test('agronomic domains give climate and root water more impact than instantaneous CO2', () => {
  const optimal = {
    airTemp: 24, humidity: 65, vpd: 1, soilMoisture: 55,
    ec: 2.3, ph: 6.1, soilEc: 2, leafTemp: 22,
    soilTemp: 22, waterTemp: 20, co2: 1000
  };
  const climateStress = buildScoreFromMetricValues({ ...optimal, vpd: 2.2 });
  const rootWaterStress = buildScoreFromMetricValues({ ...optimal, soilMoisture: 95 });
  const carbonStress = buildScoreFromMetricValues({ ...optimal, co2: 1800 });

  assert.ok(climateStress.score < carbonStress.score);
  assert.ok(rootWaterStress.score < carbonStress.score);
  assert.equal(climateStress.mainDriver, 'vpd');
  assert.equal(climateStress.scoreModelVersion, '2.1.0');
});

test('adding an optimal CO2 sensor does not change a climate-only section score', () => {
  const profile = {
    airTemp: { optimal: [19, 21] },
    humidity: { optimal: [50, 70] },
    vpd: { optimal: [0.5, 0.8] },
    co2: { optimal: [350, 2000] }
  };
  const climateValues = { airTemp: 19.8, humidity: 54.2, vpd: 1.05 };
  const withoutCo2 = buildScoreFromMetricValues(climateValues, profile);
  const withOptimalCo2 = buildScoreFromMetricValues({ ...climateValues, co2: 581 }, profile);

  assert.equal(withOptimalCo2.score, withoutCo2.score);
  assert.equal(withOptimalCo2.conditionStatus, withoutCo2.conditionStatus);
  assert.equal(withOptimalCo2.mainDriver, withoutCo2.mainDriver);
});

test('instantaneous CO2 cannot create a disproportionate limiting-factor penalty', () => {
  const optimalClimate = { airTemp: 24, humidity: 65, vpd: 1 };
  const baseline = buildScoreFromMetricValues(optimalClimate);
  const extremeCo2 = buildScoreFromMetricValues({ ...optimalClimate, co2: 2500 });

  assert.equal(baseline.score, 100);
  assert.ok(extremeCo2.score >= 90);
  assert.ok(baseline.score - extremeCo2.score <= 10);
  assert.equal(extremeCo2.mainDriver, 'co2');
});

test('correlated climate readings share one score domain', () => {
  const result = buildScoreFromMetricValues({ airTemp: 30, humidity: 80, vpd: 1.7 });
  assert.equal(result.scoreGroups.length, 1);
  assert.equal(result.scoreGroups[0].id, 'climate');
  assert.deepEqual(result.scoreGroups[0].metrics.sort(), ['airTemp', 'humidity', 'vpd']);
});

test('instantaneous light is a context metric, not a score penalty', () => {
  const contextualOnly = buildScoreFromMetricValues({ lux: 0 });
  const withOptimalClimate = buildScoreFromMetricValues({ airTemp: 24, lux: 0 });
  assert.equal(contextualOnly.score, null);
  assert.equal(withOptimalClimate.score, 100);
});

test('today actions rank critical live readings and suppress duplicate climate advice', () => {
  const now = Date.parse('2026-07-14T12:00:00Z');
  const nodeRows = [
    { last_received_at: '2026-07-14T11:59:00Z' },
    { last_received_at: '2026-07-14T11:58:00Z' }
  ];
  const measurements = [
    {
      time: '2026-07-14T11:59:00Z', temperature: 34, humidity: 92, co2: 300,
      raw_object: { expected_uplink_interval_s: 300, sensors: { sht45: { present: true }, scd41: { present: true } } }
    },
    {
      time: '2026-07-14T11:58:00Z', temperature: 32, humidity: 88, co2: 350,
      raw_object: { expected_uplink_interval_s: 300, sensors: { sht45: { present: true }, scd41: { present: true } } }
    }
  ];
  const profileMetrics = {
    airTemp: { optimal: [20, 24], action: 'Open the roof vents in stages.' },
    humidity: { optimal: [60, 70] },
    co2: { optimal: [700, 900] }
  };
  const current = buildCurrentMetricEvaluations(nodeRows, measurements, profileMetrics, now);
  const actions = buildTodayActions([{
    section: { id: 'section-1', name: 'North block', area_id: 'area-1', area_name: 'Main greenhouse', crop_profile: 'tomato' },
    profileMetrics,
    scoreRules: current.scoreRules,
    evaluations: current.evaluations,
    observedAtByMetric: { airTemp: measurements[0].time, humidity: measurements[0].time, vpd: measurements[0].time, co2: measurements[0].time },
    reportingNodes: 2,
    registeredNodes: 2
  }]);

  assert.equal(actions.length, 2);
  assert.equal(actions[0].state, 'critical');
  assert.equal(actions.filter((action) => ['airTemp', 'humidity', 'vpd'].includes(action.metricId)).length, 1);
  assert.equal(actions.some((action) => action.metricId === 'co2'), true);
  assert.equal(actions.every((action) => action.confidence === 'high'), true);
});

test('today actions ignore stale measurements and return no work for optimal readings', () => {
  const profileMetrics = { airTemp: { optimal: [20, 24] }, humidity: { optimal: [60, 70] } };
  const current = buildCurrentMetricEvaluations(
    [{ last_received_at: '2026-07-14T08:00:00Z' }],
    [{ time: '2026-07-14T08:00:00Z', temperature: 40, humidity: 90, raw_object: { expected_uplink_interval_s: 300, sensors: { sht45: { present: true } } } }],
    profileMetrics,
    Date.parse('2026-07-14T12:00:00Z')
  );
  assert.deepEqual(current.evaluations, []);
  assert.deepEqual(buildTodayActions([{
    section: { id: 'section-1', name: 'North block' },
    profileMetrics,
    scoreRules: current.scoreRules,
    evaluations: current.evaluations
  }]), []);
});

test('today actions exclude context-only light deviations', () => {
  const actions = buildTodayActions([{
    section: { id: 'section-1', name: 'North block' },
    profileMetrics: {},
    scoreRules: {
      lux: { growth: false, optimal: [10000, 30000] }
    },
    evaluations: [
      { metricId: 'lux', state: 'critical', severity: 1, direction: 'low', value: 0 }
    ]
  }]);
  assert.deepEqual(actions, []);
});

test('organization overview can return checks beyond the first three Sections', () => {
  const profileMetrics = { airTemp: { optimal: [20, 22] } };
  const scoreRules = buildScoreRules(profileMetrics);
  const snapshots = Array.from({ length: 5 }, (_, index) => ({
    section: {
      id: `section-${index + 1}`,
      area_id: index < 3 ? 'area-1' : 'area-2',
      name: `Section ${index + 1}`
    },
    profileMetrics,
    scoreRules,
    evaluations: [evaluateMetricValue('airTemp', 28 + index, scoreRules)]
  }));

  const actions = buildTodayActions(snapshots, { limit: 10 });
  assert.equal(actions.length, 5);
  assert.equal(actions.some((action) => action.areaId === 'area-2'), true);
});

test('agronomic interaction catalogue has 25 complete and unique rules', () => {
  assert.equal(AGRONOMIC_INTERACTION_RULES.length, 25);
  assert.equal(new Set(AGRONOMIC_INTERACTION_RULES.map((rule) => rule.id)).size, 25);
  for (const rule of AGRONOMIC_INTERACTION_RULES) {
    assert.ok(rule.primaryMetric);
    assert.ok(rule.requiredMetrics.length >= 2);
    assert.equal(rule.requiredMetrics.includes(rule.primaryMetric), true);
    assert.ok(rule.title);
    assert.ok(rule.reason);
    assert.ok(rule.recommendedAction);
    assert.ok(rule.expectedEffect);
  }
});

test('combined high VPD and dry root zone creates one explainable interaction action', () => {
  const profileMetrics = {
    vpd: { optimal: [0.8, 1.2] },
    soilMoisture: { optimal: [45, 60] }
  };
  const scoreRules = buildScoreRules(profileMetrics);
  const actions = buildTodayActions([{
    section: { id: 'section-1', name: 'North block', area_id: 'area-1' },
    profileMetrics,
    scoreRules,
    evaluations: [
      evaluateMetricValue('vpd', 2.1, scoreRules),
      evaluateMetricValue('soilMoisture', 30, scoreRules)
    ],
    observedAtByMetric: { vpd: '2026-07-24T09:00:00Z', soilMoisture: '2026-07-24T09:00:00Z' },
    reportingNodes: 2,
    registeredNodes: 2
  }]);

  assert.equal(actions.length, 1);
  assert.equal(actions[0].ruleId, 'ATM_ROOT_DROUGHT');
  assert.equal(actions[0].id.startsWith('section-1:soilMoisture:'), true);
  assert.deepEqual(actions[0].relatedMetrics, ['vpd', 'soilMoisture']);
  assert.equal(actions[0].relatedReadings.length, 2);
  assert.equal(actions[0].confidence, 'high');
  assert.equal(actions[0].diagnosis.status, 'observed_condition');
});

test('wet roots with hot canopy recommend uptake checks instead of more irrigation', () => {
  const profileMetrics = {
    vpd: { optimal: [0.8, 1.2] },
    soilMoisture: { optimal: [45, 60] },
    leafTemp: { optimal: [20, 25] }
  };
  const scoreRules = buildScoreRules(profileMetrics);
  const actions = buildTodayActions([{
    section: { id: 'section-1', name: 'North block' },
    profileMetrics,
    scoreRules,
    evaluations: [
      evaluateMetricValue('vpd', 2, scoreRules),
      evaluateMetricValue('soilMoisture', 80, scoreRules),
      evaluateMetricValue('leafTemp', 31, scoreRules)
    ]
  }]);

  const action = actions.find((item) => item.ruleId === 'WET_ROOT_UPTAKE_LIMIT');
  assert.ok(action);
  assert.match(action.title, /root uptake/i);
  assert.match(action.recommendedAction, /Do not irrigate automatically/i);
});

test('condensation interaction uses calculated leaf dew-point margin', () => {
  const profileMetrics = {
    airTemp: { optimal: [20, 24] },
    humidity: { optimal: [55, 70] },
    leafTemp: { optimal: [20, 24] }
  };
  const scoreRules = buildScoreRules(profileMetrics);
  const actions = buildTodayActions([{
    section: { id: 'section-1', name: 'North block' },
    profileMetrics,
    scoreRules,
    evaluations: [
      evaluateMetricValue('airTemp', 22, scoreRules),
      evaluateMetricValue('humidity', 92, scoreRules),
      evaluateMetricValue('leafTemp', 21, scoreRules)
    ]
  }]);

  const action = actions.find((item) => item.ruleId === 'CONDENSATION_IMMINENT');
  assert.ok(action);
  assert.ok(action.derived.dewPointMargin <= 1);
  assert.deepEqual(action.relatedMetrics, ['airTemp', 'humidity', 'leafTemp']);
});

test('interaction rules never infer missing required sensor values', () => {
  const profileMetrics = {
    vpd: { optimal: [0.8, 1.2] },
    soilMoisture: { optimal: [45, 60] }
  };
  const scoreRules = buildScoreRules(profileMetrics);
  const actions = buildTodayActions([{
    section: { id: 'section-1', name: 'North block' },
    profileMetrics,
    scoreRules,
    evaluations: [evaluateMetricValue('vpd', 2, scoreRules)]
  }]);
  assert.equal(actions.some((item) => item.ruleType === 'interaction'), false);
});

test('single climate deviation still produces a likely diagnosis from installed node context', () => {
  const profileMetrics = {
    airTemp: { optimal: [20, 24] },
    humidity: { optimal: [55, 70] },
    vpd: { optimal: [0.8, 1.2] }
  };
  const scoreRules = buildScoreRules(profileMetrics);
  const actions = buildTodayActions([{
    section: { id: 'section-1', name: 'North block' },
    profileMetrics,
    scoreRules,
    evaluations: [
      evaluateMetricValue('airTemp', 31, scoreRules),
      evaluateMetricValue('humidity', 65, scoreRules),
      evaluateMetricValue('vpd', 1.1, scoreRules)
    ]
  }]);

  assert.equal(actions.length, 1);
  assert.equal(actions[0].diagnosis.status, 'emerging');
  assert.equal(actions[0].diagnosis.title, 'Emerging canopy heat risk');
  assert.match(actions[0].diagnosis.summary, /above target/);
  assert.match(actions[0].diagnosis.summary, /persistence over time would confirm/i);
  assert.deepEqual(actions[0].relatedMetrics, ['airTemp', 'humidity', 'vpd']);
  assert.deepEqual(actions[0].diagnosis.missingMetrics, ['leafTemp']);
});

test('diagnosis treats tiny humidity deviations as sensor tolerance rather than drying stress', () => {
  const profileMetrics = {
    airTemp: { optimal: [19, 20] },
    humidity: { optimal: [50, 70] },
    vpd: { optimal: [0.5, 2] }
  };
  const scoreRules = buildScoreRules(profileMetrics);
  const actions = buildTodayActions([{
    section: { id: 'section-1', name: 'Lettuce front' },
    profileMetrics,
    scoreRules,
    evaluations: [
      evaluateMetricValue('airTemp', 25.8, scoreRules),
      evaluateMetricValue('humidity', 49.8, scoreRules),
      evaluateMetricValue('vpd', 1.7, scoreRules)
    ]
  }]);

  assert.match(actions[0].diagnosis.summary, /5.8 °C above target/);
  assert.match(actions[0].diagnosis.summary, /close to its target boundary/);
  assert.doesNotMatch(actions[0].diagnosis.summary, /low relative humidity increases drying demand/);
});

test('scenario simulator returns stable result when selected conditions are inside profile targets', () => {
  const result = simulateAgronomicScenario({
    profileMetrics: {
      airTemp: { optimal: [19, 21] },
      humidity: { optimal: [50, 70] },
      vpd: { optimal: [0.5, 2] }
    },
    values: { airTemp: 20, humidity: 60 },
    durationMinutes: 30
  });
  assert.equal(result.diagnosis.status, 'stable');
  assert.equal(result.score, 100);
  assert.equal(result.action, null);
});

test('scenario simulator separates a snapshot from a sustained likely condition', () => {
  const scenario = {
    profileMetrics: {
      airTemp: { optimal: [19, 20] },
      humidity: { optimal: [50, 70] },
      vpd: { optimal: [0.5, 2] }
    },
    values: { airTemp: 25.8, humidity: 49.8 }
  };
  const snapshot = simulateAgronomicScenario({ ...scenario, durationMinutes: 1 });
  const sustained = simulateAgronomicScenario({ ...scenario, durationMinutes: 30 });
  assert.equal(snapshot.diagnosis.status, 'emerging');
  assert.equal(snapshot.diagnosis.temporalStatus, 'snapshot');
  assert.equal(sustained.diagnosis.status, 'likely');
  assert.equal(sustained.diagnosis.temporalStatus, 'persistent');
  assert.match(sustained.diagnosis.summary, /persists for 30 minutes/);
});

test('scenario simulator does not mistake low RH for drying when cold air keeps VPD in target', () => {
  const result = simulateAgronomicScenario({
    profileMetrics: {
      airTemp: { optimal: [19, 20] },
      humidity: { optimal: [50, 70] },
      vpd: { optimal: [0.5, 2] }
    },
    values: { airTemp: 10, humidity: 23 },
    durationMinutes: 60
  });

  assert.equal(result.diagnosis.title, 'Cold-limited growth is the primary constraint');
  assert.match(result.diagnosis.summary, /low RH is not producing excessive atmospheric water demand/i);
  assert.match(result.diagnosis.mechanism, /root water and nutrient uptake/i);
  assert.match(result.diagnosis.decision, /temperature profile first/i);
  assert.match(result.diagnosis.avoid, /Do not humidify or increase irrigation/i);
  assert.deepEqual(result.diagnosis.evidence.ruleIds, ['S001', 'S003']);
  assert.ok(result.derivedValues.vpd >= 0.5 && result.derivedValues.vpd <= 2);
});

test('scenario simulator confirms a multi-parameter water stress rule', () => {
  const result = simulateAgronomicScenario({
    profileMetrics: {
      airTemp: { optimal: [20, 24] },
      humidity: { optimal: [55, 70] },
      vpd: { optimal: [0.8, 1.2] },
      soilMoisture: { optimal: [45, 60] }
    },
    values: { airTemp: 30, humidity: 40, soilMoisture: 30 },
    durationMinutes: 10
  });
  assert.equal(result.diagnosis.status, 'observed_condition');
  assert.equal(result.action.ruleId, 'ATM_ROOT_DROUGHT');
  assert.equal(result.diagnosis.temporalStatus, 'persistent');
  assert.match(result.diagnosis.mechanism, /water loss/i);
  assert.deepEqual(result.diagnosis.evidence.ruleIds, ['ATM_ROOT_DROUGHT']);
  assert.ok(result.derivedValues.vpd > 2);
});

test('scenario simulator rejects unsupported scenario shapes', () => {
  assert.throws(
    () => simulateAgronomicScenario({ values: { airTemp: 20 }, durationMinutes: 10 }),
    /between 2 and 3/
  );
  assert.throws(
    () => simulateAgronomicScenario({ values: { airTemp: 20, vpd: 1.2 }, durationMinutes: 10 }),
    /unsupported parameter/
  );
  assert.throws(
    () => simulateAgronomicScenario({ values: { airTemp: 20, humidity: 60 }, durationMinutes: 0 }),
    /Duration/
  );
});

test('critical pH is a confirmed hazardous condition even without supporting root-zone context', () => {
  const result = simulateAgronomicScenario({
    profileMetrics: {
      ph: { optimal: [5.5, 6.5] },
      airTemp: { optimal: [20, 24] }
    },
    values: { ph: 4, airTemp: 22 },
    durationMinutes: 1
  });
  assert.equal(result.diagnosis.status, 'critical_condition');
  assert.equal(result.diagnosis.label, 'Critical condition');
  assert.equal(result.diagnosis.title, 'Strongly acidic nutrient solution');
  assert.match(result.diagnosis.summary, /risk of root injury/);
  assert.deepEqual(result.diagnosis.missingMetrics, ['ec', 'soilEc']);
});

test('single deviation names the missing sensors needed for agronomic confirmation', () => {
  const profileMetrics = { soilMoisture: { optimal: [45, 60] } };
  const scoreRules = buildScoreRules(profileMetrics);
  const actions = buildTodayActions([{
    section: { id: 'section-1', name: 'North block' },
    profileMetrics,
    scoreRules,
    evaluations: [evaluateMetricValue('soilMoisture', 30, scoreRules)]
  }]);

  assert.equal(actions[0].diagnosis.status, 'observed_condition');
  assert.equal(actions[0].diagnosis.label, 'Observed condition');
  assert.equal(actions[0].diagnosis.title, 'Potential root-zone water deficit');
  assert.match(actions[0].diagnosis.summary, /restrict water uptake/);
  assert.deepEqual(actions[0].diagnosis.missingMetrics, ['vpd', 'soilEc', 'soilTemp']);
  assert.equal(actions[0].relatedReadings.length, 1);
});

test('tiny warning deviations remain visible without creating a priority action', () => {
  const profileMetrics = { vpd: { optimal: [0.8, 1.2] } };
  const scoreRules = buildScoreRules(profileMetrics);
  const evaluation = evaluateMetricValue('vpd', 1.21, scoreRules);
  const actions = buildTodayActions([{
    section: { id: 'section-1', name: 'North block' },
    profileMetrics,
    scoreRules,
    evaluations: [evaluation]
  }]);

  assert.equal(evaluation.state, 'warning');
  assert.ok(evaluation.severity < 0.05);
  assert.deepEqual(actions, []);
});

test('crop risk detector finds an uneven zone even when its average can look acceptable', () => {
  const snapshots = [{
    section: { id: 'section-1', area_id: 'area-1', name: 'North bed', area_name: 'Greenhouse' },
    nodes: [{ name: 'N1' }, { name: 'N2' }, { name: 'N3' }],
    measurements: [
      { temperature: 19, raw_object: { sensors: { sht4x: { present: true } } } },
      { temperature: 21, raw_object: { sensors: { sht4x: { present: true } } } },
      { temperature: 23, raw_object: { sensors: { sht4x: { present: true } } } }
    ],
    nodeStatuses: ['live', 'live', 'live'],
    profileMetrics: { airTemp: { label: 'Air temperature', unit: '°C' } },
    scoreRules: { airTemp: { optimal: [18, 24], growth: true } },
    observedAtByMetric: { airTemp: '2026-07-29T08:00:00Z' },
    registeredNodes: 3
  }];

  const risks = buildUniformityRisks(snapshots);
  assert.equal(risks.length, 1);
  assert.equal(risks[0].riskKind, 'uniformity');
  assert.equal(risks[0].verificationMode, 'uniformity');
  assert.equal(risks[0].value, 4);
  assert.equal(risks[0].reportingNodes, 3);
  assert.match(risks[0].likelyCause, /heating|ventilation/i);
});

test('uniformity uses practical per-metric warning and critical limits', () => {
  assert.deepEqual(uniformityLimits('airTemp', [18, 23]), { warning: 2, critical: 3, recovery: 1.6 });
  assert.deepEqual(uniformityLimits('humidity', [65, 78]), { warning: 8, critical: 12, recovery: 6.4 });
  assert.deepEqual(uniformityLimits('vpd', [0.6, 1]), { warning: 0.4, critical: 0.6, recovery: 0.32 });
  assert.deepEqual(uniformityLimits('co2', [650, 950]), { warning: 200, critical: 350, recovery: 160 });
});

test('uniformity ignores short warnings and keeps an active episode through its recovery band', () => {
  const snapshot = (temperatures) => ({
    section: { id: 'section-1', area_id: 'area-1', name: 'North bed', area_name: 'Greenhouse' },
    nodes: [{ name: 'N1' }, { name: 'N2' }, { name: 'N3' }],
    measurements: temperatures.map((temperature) => ({ temperature })),
    nodeStatuses: ['live', 'live', 'live'],
    profileMetrics: { airTemp: { label: 'Air temperature', unit: '°C' } },
    scoreRules: { airTemp: { optimal: [18, 23], growth: true } },
    observedAtByMetric: { airTemp: '2026-08-20T08:00:00Z' },
    registeredNodes: 3
  });
  const now = new Date('2026-08-20T08:20:00Z');
  const warningRisk = buildUniformityRisks([snapshot([20, 21, 22.5])])[0];
  assert.equal(warningRisk.triggered, true);

  const recentEpisode = new Map([[warningRisk.id, {
    first_detected_at: '2026-08-20T08:10:00Z',
    previous_deviation: 2.4,
    current_deviation: 2.5
  }]]);
  assert.equal(buildCropRisks([], [snapshot([20, 21, 22.5])], recentEpisode, now).length, 0);

  const matureEpisode = new Map([[warningRisk.id, {
    first_detected_at: '2026-08-20T08:04:00Z',
    previous_deviation: 2.4,
    current_deviation: 2.5
  }]]);
  assert.equal(buildCropRisks([], [snapshot([20, 21, 22.5])], matureEpisode, now).length, 1);

  const recoveryCandidate = buildUniformityRisks([snapshot([20, 20.8, 21.8])])[0];
  assert.equal(recoveryCandidate.triggered, false);
  assert.equal(buildCropRisks([], [snapshot([20, 20.8, 21.8])], matureEpisode, now).length, 1);
  assert.equal(buildUniformityRisks([snapshot([20, 20.5, 21.5])]).length, 0);
  assert.equal(UNIFORMITY_WARNING_PERSISTENCE_MINUTES, 15);
  assert.equal(UNIFORMITY_CRITICAL_PERSISTENCE_MINUTES, 5);
});

test('uniformity detection uses a bounded recent per-node median and lifecycle hysteresis', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  assert.match(source, /m\.time >= now\(\) - interval '20 minutes'/);
  assert.match(source, /ORDER BY m\.time DESC\s+LIMIT 30/);
  assert.match(source, /medianMeasurementWindow\(recent\)/);
  assert.match(source, /risk\.riskKind === 'uniformity' && risk\.triggered === false/);
  assert.match(source, /WHERE organization_id=\$1 AND risk_id=\$2 AND active=true/);
});

test('crop risks prioritize worsening, persistent and broad conditions', () => {
  const actions = [{
    id: 'section-1:airTemp:high',
    sectionId: 'section-1',
    metricId: 'airTemp',
    state: 'critical',
    severity: 0.8,
    value: 29,
    target: [20, 24],
    observedAt: '2026-07-29T08:00:00Z'
  }];
  const snapshots = [{
    section: { id: 'section-1' },
    nodes: [{ name: 'N1' }, { name: 'N2' }, { name: 'N3' }],
    measurements: [
      { temperature: 29, raw_object: { sensors: { sht4x: { present: true } } } },
      { temperature: 28, raw_object: { sensors: { sht4x: { present: true } } } },
      { temperature: 23, raw_object: { sensors: { sht4x: { present: true } } } }
    ],
    nodeStatuses: ['live', 'live', 'live'],
    registeredNodes: 3,
    scoreRules: {}
  }];
  const episodes = new Map([['section-1:airTemp:high', {
    first_detected_at: '2026-07-29T06:00:00Z',
    previous_deviation: 3
  }]]);
  const risks = buildCropRisks(actions, snapshots, episodes, new Date('2026-07-29T09:00:00Z'));

  assert.equal(risks[0].trend, 'worsening');
  assert.equal(risks[0].durationMinutes, 180);
  assert.equal(risks[0].affectedNodes, 2);
  assert.equal(risks[0].affectedFraction, 2 / 3);
  assert.ok(risks[0].priorityScore > 70);
});

test('canonical alerts deduplicate metric and offline conditions with stable tenant-scoped ids', () => {
  const snapshots = [{
    section: {
      id: 'section-1',
      area_id: 'area-1',
      name: 'Tomatoes',
      area_name: 'Greenhouse 1'
    },
    nodes: [
      { dev_eui: 'ABCDEF0123456789', name: 'Node 1', last_received_at: '2026-07-25T10:00:00Z' }
    ],
    measurements: [null],
    nodeStatuses: ['offline'],
    profileMetrics: {
      airTemp: { label: 'Air temperature', unit: '°C' }
    },
    scoreRules: {
      airTemp: { optimal: [21, 22], growth: true },
      lux: { optimal: [10000, 35000], growth: false }
    },
    evaluations: [
      { metricId: 'airTemp', value: 25.5, state: 'critical', direction: 'high' },
      { metricId: 'lux', value: 0, state: 'warning', direction: 'low' }
    ],
    observedAtByMetric: { airTemp: '2026-07-25T10:00:00Z' },
    latestReceivedAt: '2026-07-25T10:00:00Z'
  }];

  const alerts = buildCanonicalAlerts(snapshots);
  assert.deepEqual(alerts.map((alert) => alert.id), [
    'metric:area-1:section-1:airTemp',
    'offline:area-1:section-1:abcdef0123456789'
  ]);
  assert.equal(alerts[0].tone, 'critical');
  assert.equal(alerts[0].currentValue, 25.5);
  assert.equal(alerts[0].targetLow, 21);
  assert.equal(alerts[0].targetHigh, 22);
  assert.equal(canonicalAlertContext(alerts[0]).direction, 'above');
});

test('canonical alerts only mark a condition clear after current recovery evidence', () => {
  const recovered = buildCanonicalAlertState([{
    section: { id: 'section-1', area_id: 'area-1', name: 'Tomatoes', area_name: 'Greenhouse 1' },
    nodes: [{ dev_eui: 'abcdef0123456789' }],
    measurements: [{}],
    nodeStatuses: ['live'],
    profileMetrics: {},
    scoreRules: { airTemp: { optimal: [21, 22], growth: true } },
    evaluations: [{ metricId: 'airTemp', value: 21.5, state: 'optimal', direction: 'inside' }]
  }]);
  assert.deepEqual(recovered.alerts, []);
  assert.deepEqual(recovered.clearableIds.sort(), [
    'metric:area-1:section-1:airTemp',
    'offline:area-1:section-1:abcdef0123456789'
  ]);

  const unavailable = buildCanonicalAlertState([{
    section: { id: 'section-1', area_id: 'area-1', name: 'Tomatoes', area_name: 'Greenhouse 1' },
    nodes: [{ dev_eui: 'abcdef0123456789' }],
    measurements: [null],
    nodeStatuses: ['offline'],
    profileMetrics: {},
    scoreRules: {},
    evaluations: []
  }]);
  assert.equal(unavailable.clearableIds.includes('metric:area-1:section-1:airTemp'), false);
});

test('completed actions wait for a metric-specific verification window and enough samples', () => {
  const action = { metricId: 'humidity', value: 88, target: [60, 70] };
  const feedback = { status: 'completed', createdAt: '2026-07-14T12:00:00Z' };
  const samples = [
    { value: 80, observedAt: '2026-07-14T12:10:00Z' },
    { value: 76, observedAt: '2026-07-14T12:20:00Z' },
    { value: 72, observedAt: '2026-07-14T12:30:00Z' }
  ];

  const tooEarly = evaluateActionOutcome(action, feedback, { samples }, '2026-07-14T12:05:00Z');
  assert.equal(tooEarly.state, 'awaiting_data');
  assert.equal(tooEarly.requiredSampleCount, 3);

  const collecting = evaluateActionOutcome(action, feedback, { samples: samples.slice(0, 2) }, '2026-07-14T12:30:00Z');
  assert.equal(collecting.state, 'awaiting_data');
  assert.equal(collecting.sampleCount, 2);

  const expired = evaluateActionOutcome(action, feedback, { samples: samples.slice(0, 2) }, '2026-07-14T13:01:00Z');
  assert.equal(expired.state, 'insufficient_data');

  const improving = evaluateActionOutcome(action, feedback, { samples }, '2026-07-14T12:31:00Z');
  assert.equal(improving.state, 'improving');
  assert.equal(improving.baselineValue, 88);
  assert.equal(improving.currentValue, 76);
  assert.equal(improving.sampleCount, 3);
  assert.equal(evaluateActionOutcome(action, { ...feedback, status: 'deferred' }, {}).state, 'not_applicable');
});

test('started checks remain explicitly in progress until completion is recorded', () => {
  const outcome = evaluateActionOutcome(
    { metricId: 'airTemp', value: 30, target: [18, 22] },
    { status: 'in_progress', createdAt: '2026-07-14T12:00:00Z' }
  );
  assert.equal(outcome.state, 'not_applicable');
  assert.equal(outcome.label, 'Check in progress');
});

test('action workflow cannot skip Start or restart the same submitted observation', () => {
  assert.equal(isActionFeedbackTransitionAllowed(null, 'completed'), false);
  assert.equal(isActionFeedbackTransitionAllowed('deferred', 'completed'), false);
  assert.equal(isActionFeedbackTransitionAllowed('in_progress', 'completed'), true);
  assert.equal(isActionFeedbackTransitionAllowed('completed', 'in_progress'), false);
  assert.equal(isActionFeedbackTransitionAllowed(null, 'in_progress'), true);
  assert.equal(isActionFeedbackTransitionAllowed('in_progress', 'in_progress'), false);
  assert.equal(isActionFeedbackTransitionAllowed('in_progress', 'failed'), true);
  assert.equal(isActionFeedbackTransitionAllowed(null, 'failed'), false);
});

test('action verification never interprets missing values as a real zero', () => {
  const outcome = evaluateActionOutcome(
    { metricId: 'humidity', value: null, target: [60, 70] },
    { status: 'completed', createdAt: '2026-07-14T12:00:00Z' },
    { samples: [
      { value: null, observedAt: '2026-07-14T12:10:00Z' },
      { value: '', observedAt: '2026-07-14T12:20:00Z' },
      { value: false, observedAt: '2026-07-14T12:30:00Z' }
    ] },
    '2026-07-14T13:01:00Z'
  );
  assert.equal(outcome.baselineValue, null);
  assert.equal(outcome.currentValue, null);
  assert.equal(outcome.sampleCount, 0);
  assert.equal(outcome.state, 'insufficient_data');
});

test('action verification uses a stable median and ignores later unrelated recovery', () => {
  const action = { metricId: 'humidity', value: 88, target: [60, 70] };
  const feedback = { status: 'completed', createdAt: '2026-07-14T12:00:00Z' };
  const outcome = evaluateActionOutcome(action, feedback, { samples: [
    { value: 76, observedAt: '2026-07-14T12:10:00Z' },
    { value: 200, observedAt: '2026-07-14T12:20:00Z' },
    { value: 72, observedAt: '2026-07-14T12:30:00Z' },
    { value: 68, observedAt: '2026-07-14T12:40:00Z' }
  ] }, '2026-07-14T13:30:00Z');

  assert.equal(outcome.state, 'improving');
  assert.equal(outcome.currentValue, 76);
  assert.equal(outcome.observedAt, '2026-07-14T12:30:00Z');
  assert.equal(outcome.method, 'median-first-qualified-samples');
});

test('action verification upgrades improvement when a later stable window reaches target', () => {
  const action = { metricId: 'airTemp', value: 19, target: [21, 22] };
  const feedback = { status: 'completed', createdAt: '2026-07-14T12:00:00Z' };
  const samples = [19.6, 20, 20.4, 21, 21.2, 21.4].map((value, index) => ({
    value,
    observedAt: `2026-07-14T12:${10 + index * 10}:00Z`
  }));

  const initiallyImproving = evaluateActionOutcome(
    action,
    feedback,
    { samples },
    '2026-07-14T12:31:00Z'
  );
  assert.equal(initiallyImproving.state, 'improving');
  assert.equal(initiallyImproving.label, 'Improvement verified');

  const targetReached = evaluateActionOutcome(
    action,
    feedback,
    { samples },
    '2026-07-14T12:51:00Z'
  );
  assert.equal(targetReached.state, 'target_reached');
  assert.equal(targetReached.label, 'Target reached');
  assert.equal(targetReached.currentValue, 21);
  assert.equal(targetReached.observedAt, '2026-07-14T12:50:00Z');
  assert.equal(targetReached.method, 'median-first-target-window');
});

test('action verification separates target reached, sensor noise and worsening', () => {
  const action = { metricId: 'humidity', value: 88, target: [60, 70] };
  const feedback = { status: 'completed', createdAt: '2026-07-14T12:00:00Z' };
  const evidence = (values) => ({ samples: values.map((value, index) => ({
    value,
    observedAt: `2026-07-14T12:${10 + index * 10}:00Z`
  })) });

  assert.equal(evaluateActionOutcome(action, feedback, evidence([69, 68, 67]), '2026-07-14T12:31:00Z').state, 'target_reached');
  assert.equal(evaluateActionOutcome(action, feedback, evidence([87.5, 88, 88.5]), '2026-07-14T12:31:00Z').state, 'unchanged');
  assert.equal(evaluateActionOutcome(action, feedback, evidence([90, 92, 94]), '2026-07-14T12:31:00Z').state, 'worsened');
  assert.deepEqual(getActionVerificationPolicy('vpd'), {
    delayMinutes: 10,
    windowMinutes: 60,
    minSamples: 3,
    noiseFloor: 0.03
  });
});

test('historical score snapshots use the same canonical score model', () => {
  const healthy = buildScoreFromMetricValues({ airTemp: 20, humidity: 60, co2: 700 }, {
    airTemp: { optimal: [18, 22] }, humidity: { optimal: [50, 70] }, co2: { optimal: [500, 900] }
  });
  const hot = buildScoreFromMetricValues({ airTemp: 30, humidity: 60, co2: 700 }, {
    airTemp: { optimal: [18, 22] }, humidity: { optimal: [50, 70] }, co2: { optimal: [500, 900] }
  });
  assert.equal(healthy.score, 100);
  assert.equal(healthy.mainDriver, null);
  assert.ok(hot.score < healthy.score);
  assert.equal(hot.mainDriver, 'airTemp');
});

test('all supported product parameters have explicit scoring or context-only rules', () => {
  const persistedMetrics = [
    'airTemp', 'humidity', 'co2', 'lux', 'soilTemp', 'vpd', 'soilMoisture',
    'ec', 'ph', 'leafTemp', 'soilEc', 'waterTemp'
  ];
  const rules = buildScoreRules({});
  assert.equal(rules.lux.growth, false);
  assert.deepEqual(persistedMetrics.filter((key) => !rules[key]), []);
  assert.deepEqual(persistedMetrics.filter((key) => key !== 'vpd' && !METRIC_TO_COLUMN[key]), []);
});

test('rate limiter expires attempts and can reset successful keys', () => {
  const limiter = createMemoryRateLimiter({ limit: 2, windowMs: 1000 });
  limiter.record('client', 0);
  assert.equal(limiter.isLimited('client', 0), false);
  limiter.record('client', 10);
  assert.equal(limiter.isLimited('client', 10), true);
  assert.equal(limiter.isLimited('client', 1001), false);
  limiter.record('client', 2000);
  limiter.reset('client');
  assert.equal(limiter.isLimited('client', 2000), false);
});

test('score ignores values from sensors explicitly reported as absent', () => {
  const state = buildSectionDashboardState(
    [{ last_received_at: new Date().toISOString() }],
    [{
      time: new Date().toISOString(),
      temperature: 24,
      humidity: 65,
      soil_temperature: 0,
      raw_object: {
        expected_uplink_interval_s: 300,
        sensors: {
          sht45: { present: true },
          scd41: { present: true },
          ds18b20: { present: false }
        }
      }
    }],
    {}
  );
  assert.equal(state.availableMetrics.includes('soilTemp'), false);
  assert.notEqual(state.mainDriver, 'soilTemp');
  assert.deepEqual(state.coverage, {
    liveMetrics: 3,
    expectedMetrics: 4,
    reportingNodes: 1,
    registeredNodes: 1
  });
  assert.deepEqual(state.configuredMetrics.sort(), ['airTemp', 'co2', 'humidity', 'vpd']);
});

test('dashboard exposes the exact main condition needed for a corrective instruction', () => {
  const now = new Date().toISOString();
  const state = buildSectionDashboardState(
    [{ last_received_at: now, last_sensor_presence: { sht45: true } }],
    [{
      time: now,
      temperature: 21.4,
      humidity: 60,
      raw_object: {
        expected_uplink_interval_s: 300,
        sensors: { sht45: { present: true } }
      }
    }],
    {
      airTemp: { optimal: [19, 20] },
      humidity: { optimal: [50, 70] },
      vpd: { optimal: [0.5, 2] }
    }
  );

  assert.equal(state.conditionStatus, 'warning');
  assert.equal(state.mainDriver, 'airTemp');
  assert.deepEqual(state.mainCondition, {
    metricId: 'airTemp',
    value: 21.4,
    state: 'warning',
    direction: 'high',
    severity: state.mainCondition.severity,
    target: [19, 20]
  });
});

test('coverage denominator follows currently detected sensor hardware', () => {
  const now = new Date().toISOString();
  const internalOnly = buildSectionDashboardState(
    [{ last_received_at: now, last_sensor_presence: { sht45: true, scd41: false, ds18b20: false } }],
    [{
      time: now,
      temperature: 24,
      humidity: 65,
      raw_object: { expected_uplink_interval_s: 300, sensors: { sht45: { present: true }, scd41: { present: false }, ds18b20: { present: false } } }
    }],
    {}
  );
  assert.equal(internalOnly.coverage.liveMetrics, 3);
  assert.equal(internalOnly.coverage.expectedMetrics, 3);

  const fullyConnected = buildSectionDashboardState(
    [{ last_received_at: now, last_sensor_presence: { sht45: true, scd41: true, ds18b20: true } }],
    [{
      time: now,
      temperature: 24,
      humidity: 65,
      co2: 600,
      soil_temperature: 20,
      raw_object: { expected_uplink_interval_s: 300, sensors: { sht45: { present: true }, scd41: { present: true }, ds18b20: { present: true } } }
    }],
    {}
  );
  assert.equal(fullyConnected.coverage.liveMetrics, 5);
  assert.equal(fullyConnected.coverage.expectedMetrics, 5);
});

test('coverage accepts boolean-like presence values from older decoders', () => {
  const now = new Date().toISOString();
  const state = buildSectionDashboardState(
    [{ last_received_at: now, last_sensor_presence: { sht45: 'true', scd41: '1' } }],
    [{
      time: now,
      temperature: 24,
      humidity: 65,
      raw_object: { expected_uplink_interval_s: 300, sensors: { sht45: { present: 'true' } } }
    }],
    {}
  );
  assert.equal(state.coverage.liveMetrics, 3);
  assert.equal(state.coverage.expectedMetrics, 4);
});

test('platform organization creation does not grant the creator tenant membership', () => {
  const source = fs.readFileSync(new URL('../organization-routes.js', import.meta.url), 'utf8');
  const createRoute = source.slice(
    source.indexOf("app.post('/platform/organizations'"),
    source.indexOf("app.delete('/platform/organizations/", source.indexOf("app.post('/platform/organizations'"))
  );
  assert.equal(createRoute.includes('INSERT INTO organization_memberships'), false);
});

test('platform node diagnostics are restricted to platform administrators', () => {
  const source = fs.readFileSync(new URL('../organization-routes.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.get('/platform/organizations/:organizationId/nodes'");
  const route = source.slice(routeStart, source.indexOf("app.post('/platform/organizations'", routeStart));
  assert.match(route, /requirePlatformAdmin/);
  assert.match(route, /last_error_flags/);
  assert.match(route, /last_error_counters/);
  assert.match(route, /receiving_gateways/);
  assert.match(route, /WHERE g\.organization_id=\$1/);
  assert.match(route, /recentlyReceivedNodeCount/);
  assert.equal(route.includes('device_token_hash:'), false);
});

test('platform organization members are visible only to platform administrators', () => {
  const source = fs.readFileSync(new URL('../organization-routes.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.get('/platform/organizations/:organizationId/members'");
  const route = source.slice(routeStart, source.indexOf("app.post('/platform/organizations'", routeStart));
  assert.ok(routeStart >= 0);
  assert.match(route, /requirePlatformAdmin/);
  assert.match(route, /FROM organization_memberships m/);
  assert.match(route, /JOIN users u ON u\.id=m\.user_id/);
  assert.match(route, /WHERE m\.organization_id=\$1/);
  assert.match(route, /lastLoginAt/);
  assert.match(route, /joinedAt/);
});

test('platform organization deletion removes sections before their crop profiles', () => {
  const source = fs.readFileSync(new URL('../organization-routes.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.delete('/platform/organizations/:organizationId'");
  const route = source.slice(routeStart, source.indexOf("app.get('/platform/admins'", routeStart));
  const sectionsDelete = route.indexOf('DELETE FROM sections WHERE organization_id=$1');
  const profilesDelete = route.indexOf('DELETE FROM crop_profiles WHERE organization_id=$1');

  assert.ok(routeStart >= 0);
  assert.ok(sectionsDelete >= 0);
  assert.ok(profilesDelete >= 0);
  assert.ok(sectionsDelete < profilesDelete);
});

test('platform user deletion removes external identity and every user-owned access record', () => {
  const source = fs.readFileSync(new URL('../organization-routes.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.delete('/platform/users/:userId'");
  const route = source.slice(routeStart, source.indexOf("app.patch('/platform/organizations/:organizationId/archive'", routeStart));
  const clerkDelete = route.indexOf('deleteClerkUserIdentity');
  const localDelete = route.indexOf('DELETE FROM users WHERE id=$1');

  assert.ok(routeStart >= 0);
  assert.match(route, /requireSuperAdmin/);
  assert.match(route, /clerk_user_id/);
  assert.match(route, /DELETE FROM auth_sessions WHERE user_id=\$1/);
  assert.match(route, /DELETE FROM clerk_session_contexts WHERE user_id=\$1/);
  assert.match(route, /DELETE FROM password_reset_tokens WHERE user_id=\$1/);
  assert.match(route, /DELETE FROM action_assignments WHERE assigned_to=\$1/);
  assert.match(route, /DELETE FROM invitations WHERE lower\(email\)=lower\(\$1\)/);
  assert.match(route, /DELETE FROM organization_requests WHERE user_id=\$1/);
  assert.match(route, /DELETE FROM organization_memberships WHERE user_id=\$1/);
  assert.doesNotMatch(route, /SOLE_ORGANIZATION_OWNER/);
  assert.doesNotMatch(route, /Assign another owner/);
  assert.ok(clerkDelete >= 0);
  assert.ok(localDelete >= 0);
  assert.ok(clerkDelete < localDelete, 'Clerk identity must be removed before the local account can be deleted');
});

test('super administrators can move a user between organizations without leaving orphaned access', () => {
  const source = fs.readFileSync(new URL('../organization-routes.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.patch('/platform/users/:userId/organization'");
  const route = source.slice(routeStart, source.indexOf("app.get('/platform/organization-requests'", routeStart));

  assert.ok(routeStart >= 0);
  assert.match(route, /requireSuperAdmin/);
  assert.match(route, /PROTECTED_ACCOUNT/);
  assert.match(route, /ARCHIVED_ORGANIZATION/);
  assert.match(route, /SOLE_ORGANIZATION_OWNER/);
  assert.match(route, /other_member_count/);
  assert.match(route, /operational_record_count/);
  assert.match(route, /DELETE FROM action_assignments WHERE assigned_to=\$1 AND organization_id<>\$2/);
  assert.match(route, /DELETE FROM organization_memberships WHERE user_id=\$1/);
  assert.match(route, /INSERT INTO organization_memberships/);
  assert.match(route, /DELETE FROM organizations WHERE id=ANY\(\$1::text\[\]\)/);
  assert.match(route, /removedEmptyOrganizations/);
  assert.match(route, /UPDATE auth_sessions SET revoked_at/);
  assert.match(route, /DELETE FROM clerk_session_contexts WHERE user_id=\$1/);
  assert.match(route, /status='cancelled'/);
  assert.match(route, /COMMIT/);
});

test('push notification routes are authenticated, tenant scoped and deduplicate alert delivery', () => {
  const source = fs.readFileSync(new URL('../push-notifications.js', import.meta.url), 'utf8');
  const api = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const workflows = fs.readFileSync(new URL('../workflow-routes.js', import.meta.url), 'utf8');

  assert.match(source, /app\.get\('\/push\/config', requireUserAuth/);
  assert.match(source, /app\.post\('\/push\/subscriptions', requireUserAuth/);
  assert.match(source, /app\.delete\('\/push\/subscriptions', requireUserAuth/);
  assert.match(source, /req\.user\.organizationId/);
  assert.match(source, /req\.user\.id/);
  assert.match(source, /INSERT INTO push_deliveries/);
  assert.match(source, /ON CONFLICT DO NOTHING/);
  assert.match(api, /registerPushNotificationRoutes\(app\)/);
  assert.match(workflows, /dispatchAlertPushNotifications\(tenantId, canonicalState\.alerts\)/);
});

test('platform organization listing includes active node fault counts', () => {
  const source = fs.readFileSync(new URL('../organization-routes.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.get('/platform/organizations'");
  const route = source.slice(routeStart, source.indexOf("app.get('/platform/organizations/:organizationId/nodes'", routeStart));
  assert.match(route, /fault_node_count/);
  assert.match(route, /jsonb_each/);
  assert.match(route, /faultNodeCount/);
});

test('password change verifies the current password and revokes other sessions', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const route = source.slice(
    source.indexOf("app.post('/auth/change-password'"),
    source.indexOf("async function latestForNode", source.indexOf("app.post('/auth/change-password'"))
  );
  assert.match(route, /verifyUserPassword\(currentPassword/);
  assert.match(route, /newPassword\.length < 12/);
  assert.match(route, /token_hash<>\$2/);
  assert.match(route, /hashSessionToken\(req\.cookies\.neurocrop_session\)/);
});

test('action feedback is tenant-scoped, role-protected and keeps an immutable snapshot', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.post(\n  '/actions/today/:actionId/feedback'");
  const route = source.slice(routeStart, source.indexOf("app.get('/readings/latest'", routeStart));
  assert.ok(routeStart >= 0);
  assert.match(route, /requireRole\('owner', 'admin', 'grower', 'technician'\)/);
  assert.match(route, /getSectionById\(action\.sectionId, organizationId\)/);
  assert.match(route, /action_payload/);
  assert.match(route, /req\.user\.id/);
  assert.match(route, /pg_advisory_xact_lock/);
  assert.match(route, /action\.scenario === AREA_TEMPERATURE_SCENARIO \? actionId : `\$\{actionId\}\|\$\{observedAt\}`/);
  assert.match(route, /deduplicated: true/);
  assert.match(route, /allowedExecutionTypes/);
  assert.match(route, /\['in_progress', 'completed', 'deferred', 'failed'\]/);
  assert.match(route, /status === 'completed'/);
  assert.match(route, /execution_details/);
  assert.match(route, /INVALID_ACTION_TRANSITION/);
  assert.match(route, /ACTION_STARTED_BY_ANOTHER_USER/);
  assert.match(route, /latestFeedback\.created_by !== req\.user\.id/);
  assert.match(route, /Start the check before recording performed work/);
  assert.match(route, /Record what was actually performed before requesting verification/);
});

test('action assignment only accepts active operational team members in the same tenant', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("'/actions/today/:actionId/assignment'");
  const route = source.slice(routeStart, source.indexOf("app.post(\n  '/actions/today/:actionId/feedback'", routeStart));
  assert.ok(routeStart >= 0);
  assert.match(route, /requireRole\('owner', 'admin', 'grower'\)/);
  assert.match(route, /organization_memberships/);
  assert.match(route, /m\.organization_id=\$1 AND m\.user_id=\$2/);
  assert.match(route, /u\.is_active=true/);
  assert.match(route, /action_assignments/);
  assert.match(route, /ON CONFLICT \(organization_id, action_id\)/);
  assert.match(route, /ACTION_ALREADY_STARTED/);
});

test('live agronomic actions bypass browser and intermediary caches', () => {
  const api = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const frontendApi = fs.readFileSync(new URL('../../src/services/api/neurocropApi.ts', import.meta.url), 'utf8');
  assert.match(api, /app\.get\('\/actions\/today'[\s\S]*?Cache-Control', 'no-store'/);
  assert.match(api, /app\.get\('\/actions\/history'[\s\S]*?Cache-Control', 'no-store'/);
  assert.match(api, /workflowAction:/);
  assert.match(api, /feedback\.action_payload/);
  assert.match(api, /getActionVerificationPolicy\(action\.metricId\)/);
  assert.match(api, /completedVerificationEndsAt/);
  assert.match(frontendApi, /getTodayActions:[\s\S]*?cache: 'no-store'/);
  assert.match(frontendApi, /getActionHistory:[\s\S]*?cache: 'no-store'/);
});

test('overview action summary is tenant and Area scoped', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.get('/actions/overview-summary'");
  const route = source.slice(routeStart, source.indexOf("app.get('/readings/latest'", routeStart));
  assert.ok(routeStart >= 0);
  assert.match(route, /getOrganizationId\(req\)/);
  assert.match(route, /WHERE organization_id=\$1 AND created_at >= \$2/);
  assert.match(route, /WHERE \(\$3::text='' OR s\.area_id=\$3\)/);
  assert.match(route, /n\.organization_id=af\.organization_id/);
  assert.match(route, /evaluateActionOutcome/);
  assert.match(route, /conditionsRestored/);
  assert.match(route, /medianResponseMinutes/);
});

test('action history is tenant-scoped and verifies outcomes from section measurements', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.get('/actions/history'");
  const route = source.slice(routeStart, source.indexOf("app.get('/readings/latest'", routeStart));
  assert.ok(routeStart >= 0);
  assert.match(route, /WHERE organization_id=\$1/);
  assert.match(route, /n\.organization_id=af\.organization_id/);
  assert.match(route, /evaluateActionOutcome/);
  assert.match(route, /metricSeriesSnapshot/);
  assert.match(route, /INTERVAL '4 hours'/);
  assert.match(route, /DISTINCT ON \(action_id, COALESCE\(action_payload->>'observedAt'/);
  assert.match(route, /createdByName: row\.created_by_name/);
  assert.match(route, /\saction,\s/);
});

test('action reset is tenant-scoped, administrator-only and explicitly confirmed', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.delete('/actions/reset'");
  const route = source.slice(routeStart, source.indexOf("app.get('/actions/overview-summary'", routeStart));
  assert.ok(routeStart >= 0);
  assert.match(route, /requireRole\('owner', 'admin'\)/);
  assert.match(route, /req\.body\?\.confirm/);
  assert.match(route, /!== 'RESET'/);
  assert.match(route, /DELETE FROM action_feedback/);
  assert.match(route, /WHERE organization_id=\$1/);
  assert.match(route, /\[organizationId\]/);
  assert.doesNotMatch(route, /measurements|crop_profiles|nodes/);
});

test('latest readings expose a one-hour change from a bounded historical baseline', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.get('/readings/latest'");
  const route = source.slice(routeStart, source.indexOf("async function getSectionHistoryScope", routeStart));
  assert.ok(routeStart >= 0);
  assert.match(route, /currentMeasurementTimes = currentSamples\.map/);
  assert.match(route, /unnest\(\$1::text\[\], \$2::timestamptz\[\]\) latest\(dev_eui, time\)/);
  assert.doesNotMatch(route, /DISTINCT ON \(dev_eui\)/);
  assert.match(route, /INTERVAL '1 hour'/);
  assert.match(route, /INTERVAL '80 minutes'/);
  assert.match(route, /INTERVAL '40 minutes'/);
  assert.match(route, /oneHourBaselineSourcesByMetric/);
  assert.match(route, /change1h:/);
});

test('latest readings aggregate section values and changes with an arithmetic mean', () => {
  assert.equal(meanValue([28.9, 19.4, 19.1, 19.3]), 21.675);
  assert.equal(meanValue([40, 45, 56, 57]), 49.5);
  assert.ok(Math.abs(meanValue([2.4, 1.24, 0.97, 0.97]) - 1.395) < 1e-12);
  assert.equal(meanValue([null, undefined, 'not-a-number']), null);

  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.get('/readings/latest'");
  const route = source.slice(routeStart, source.indexOf("async function getSectionHistoryScope", routeStart));
  assert.ok(routeStart >= 0);
  assert.match(route, /const value = meanValue\(values\)/);
  assert.match(route, /const oneHourChange = meanValue\(/);
  assert.match(route, /aggregation: 'section_mean'/);
});

test('latest readings keep the newest valid value per metric when uplinks are stale or partial', () => {
  const source = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.get('/readings/latest'");
  const route = source.slice(routeStart, source.indexOf("async function getSectionHistoryScope", routeStart));
  assert.ok(routeStart >= 0);
  assert.match(route, /loadRecentMeasurementsByNode\(devEuis/);
  const loader = fs.readFileSync(new URL('../recent-measurements.js', import.meta.url), 'utf8');
  assert.match(loader, /WHERE measurement\.dev_eui=\$1[\s\S]*ORDER BY measurement\.time DESC[\s\S]*LIMIT 100/);
  assert.match(loader, /concurrency = 4/);
  assert.match(route, /collectLatestKnownSourcesByMetric/);
  assert.match(route, /measurementReportsMetric\(candidate, metric\)/);
  assert.match(route, /observedAt: sample\.measurement\.time/);
  assert.match(route, /semanticallyIncludedSources\.filter/);
  assert.match(route, /status === 'live' \|\| status === 'delayed'/);
  assert.doesNotMatch(route, /const sourcesByMetric = collectSourcesByMetric\(currentSamples\)/);
});

test('Readings loads Sections through one batch with a bounded compatibility fallback', () => {
  const api = fs.readFileSync(new URL('../api.js', import.meta.url), 'utf8');
  const client = fs.readFileSync(new URL('../../src/services/api/neurocropApi.ts', import.meta.url), 'utf8');
  const workspace = fs.readFileSync(new URL('../../src/features/readings/ReadingsWorkspace.tsx', import.meta.url), 'utf8');
  const routeStart = api.indexOf("app.get('/readings/latest-batch'");
  const route = api.slice(routeStart, api.indexOf('async function getSectionHistoryScope', routeStart));
  assert.ok(routeStart >= 0);
  assert.match(route, /requireAuth/);
  assert.match(route, /getOrganizationId\(req\)/);
  assert.match(route, /sectionIds\.length > 50/);
  assert.match(api, /mapLatestReadings\(sectionIds, organizationId, concurrency = 2\)/);
  assert.match(client, /getLatestReadingsBatch/);
  assert.match(workspace, /getLatestReadingsBatch\(sections\.map/);
  assert.match(workspace, /missingSections = sections\.filter/);
  assert.match(workspace, /\['NO_DATA', 'NO_NODES'\]/);
  assert.match(workspace, /!expectedEmptySections\.has\(section\.id\)/);
  assert.match(workspace, /mapWithConcurrency\(missingSections, 2/);
  assert.match(workspace, /getLatestReadings\(section\.id\)/);
});
