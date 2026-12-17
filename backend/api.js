import { AREA_TEMPERATURE_SCENARIO, buildAreaTemperatureActions, temperatureSeriesEvidence, evaluateAreaTemperatureOutcome, mergeAreaTemperatureWorkflow } from './area-temperature.js';
import { registerAreaCultivationRoutes,resolveNodeAssignment } from './area-cultivation.js';
import { registerTelemetrySupportRoutes } from './telemetry-support-routes.js';
import { loadRecentMeasurementsByNode } from './recent-measurements.js';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { performance } from 'node:perf_hooks';
import express from 'express';
import cookieParser from 'cookie-parser';
import { query, pool } from './db.js';
import { calcVPD, calcDewPoint, calcAbsoluteHumidity } from './calculations.js';
import { meanValue } from './statistics.js';
import { METRIC_LABELS, METRIC_MAP, METRIC_UNITS, METRIC_TO_COLUMN, METRIC_INTERVAL_SEC, METRIC_SENSOR_KEYS } from './metrics.js';
import { METRIC_DEFINITIONS } from './metric-registry.js';
import { fiveMinuteExportRows, groupOriginalReadings, originalExportRows } from './measurement-export-intervals.js';
import {
  createUserSession,
  findUserForLogin,
  getMemberships,
  hashSessionToken,
  hashUserPassword,
  MAX_PASSWORD_LENGTH,
  publicUser,
  requireUserAuth as requireAuth,
  requireRole,
  revokeUserSession,
  sessionCookieClearOptions,
  sessionCookieOptions,
  verifyUserPassword
} from './auth-users.js';
import { registerTeamRoutes } from './team-routes.js';
import { registerPlatformOrganizationRoutes } from './organization-routes.js';
import { SCORE_MODEL_VERSION, buildCurrentMetricEvaluations, buildScoreFromMetricValues, buildScoreRules, buildSectionDashboardState, statusFromMeasurementTime } from './score.js';
import { getAllowedOrigins, getTrustProxyHops, publicError } from './config.js';
import { validateCropProfileMetrics } from './validation.js';
import { createMemoryRateLimiter } from './rate-limit.js';
import { runMigrations } from './migrate.js';
import { buildNodeHealth, buildNodeSupport, expectedUplinkIntervalSec } from './node-health.js';
import {
  buildTodayActions,
  evaluateActionOutcome,
  getActionVerificationPolicy,
  isActionFeedbackTransitionAllowed,
  buildCropRisks
} from './agronomy/index.js';
import { normalizeTelemetryBoolean, normalizeTelemetryNumber, sensorHasNewMeasurement, sensorMeasurementIntervalSec } from './telemetry-values.js';
import { startMeasurementRetention } from './measurement-retention.js';
import { getMeasurementRollupSeries } from './measurement-rollups.js';
import { withHistoryGaps } from './history-gaps.js';
import { registerWorkflowRoutes, startAlertNotificationMonitor } from './workflow-routes.js';
import { SIMULATOR_METRICS, simulateAgronomicScenario } from './agronomic-simulator.js';
import { registerGreenhouseMapRoutes } from './greenhouse-map-routes.js';
import { registerFarmPlanRoutes } from './farm-plan-routes.js';
import { saveSensorHeight } from './sensor-heights.js';
import { registerGatewayFactoryRoutes } from './gateway-factory-routes.js';
import { registerPasswordResetRoutes } from './password-reset-routes.js';
import { resolveOptionalClerkAuth } from './clerk-auth.js';
import { registerPushNotificationRoutes } from './push-notifications.js';
import { registerAlertEmailNotificationRoutes } from './alert-email-notifications.js';
import { createServerTiming } from './server-timing.js';
import { registerDiagnosticRoutes } from './diagnostics/routes.js';
import { startDiagnosticMonitor } from './diagnostics/repository.js';

const app = express();
app.disable('x-powered-by');
const trustProxyHops = getTrustProxyHops();
if (trustProxyHops > 0) app.set('trust proxy', trustProxyHops);
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
const PORT = parseInt(process.env.API_PORT || '3000', 10);
const HOST = '0.0.0.0';
const ALLOWED_ORIGINS = getAllowedOrigins();
const authLimiter = createMemoryRateLimiter({
  limit: Number(process.env.AUTH_LOGIN_RATE_LIMIT || 8),
  windowMs: 15 * 60 * 1000
});
const authIpLimiter = createMemoryRateLimiter({
  limit: Number(process.env.AUTH_LOGIN_IP_RATE_LIMIT || 40),
  windowMs: 15 * 60 * 1000
});
const dummyLoginPasswordHash = hashUserPassword(randomUUID());

function authAttemptKey(req) {
  const email = String(req.body?.email || '').trim().toLowerCase();
  return `${String(req.ip || 'unknown')}|${email}`;
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  const originAllowed = !origin || ALLOWED_ORIGINS.includes(origin);
  res.vary('Origin');
  if (originAllowed && origin) res.header('Access-Control-Allow-Origin', origin);
  res.header('Access-Control-Allow-Credentials', 'true');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization');
  res.header('Access-Control-Expose-Headers', 'Server-Timing');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  if (!originAllowed && !['GET', 'HEAD'].includes(req.method)) {
    return res.status(403).json({ error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Request origin is not allowed' } });
  }
  next();
});

// Keep operational details in server logs, never in 5xx API responses.
app.use((req, res, next) => {
  const sendJson = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 500 && body?.error) {
      return sendJson({ error: { code: body.error.code || 'INTERNAL_ERROR', message: 'Internal server error' } });
    }
    return sendJson(body);
  };
  next();
});

app.use(resolveOptionalClerkAuth);

registerDiagnosticRoutes(app);
registerAreaCultivationRoutes(app);
registerTeamRoutes(app);
registerPlatformOrganizationRoutes(app);
registerWorkflowRoutes(app);
registerGreenhouseMapRoutes(app);
registerFarmPlanRoutes(app);
registerGatewayFactoryRoutes(app);
registerTelemetrySupportRoutes(app, { query, requireAuth, getOrganizationId });
registerPasswordResetRoutes(app);
registerPushNotificationRoutes(app);
registerAlertEmailNotificationRoutes(app);

function getOrganizationId(req) {
  if (!req.user?.organizationId) throw new Error('Authenticated organization is missing');
  return req.user.organizationId;
}

function sendInternalError(res, code = 'INTERNAL_ERROR') {
  return res.status(500).json({ error: { code, message: 'Internal server error' } });
}

app.post('/auth/login', async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const attemptKey = authAttemptKey(req);
    const ipAttemptKey = String(req.ip || 'unknown');
    if (authLimiter.isLimited(attemptKey) || authIpLimiter.isLimited(ipAttemptKey)) {
      return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many login attempts. Try again later.' } });
    }
    const account = await findUserForLogin(email);
    const passwordValid = verifyUserPassword(password, account?.password_hash || dummyLoginPasswordHash);

    if (!account || !account.is_active || !passwordValid) {
      authLimiter.record(attemptKey);
      authIpLimiter.record(ipAttemptKey);
      return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Wrong email or password' } });
    }

    const memberships = await getMemberships(account.id);
    if (!memberships[0]) {
      return res.status(403).json({ error: { code: 'NO_ORGANIZATION', message: 'This account has no active organization' } });
    }

    const membership = memberships[0];
    const session = await createUserSession(account.id, membership.organization_id);
    authLimiter.reset(attemptKey);
    await query('UPDATE users SET last_login_at=now(), updated_at=now() WHERE id=$1', [account.id]);

    res.cookie('neurocrop_session', session.token, sessionCookieOptions());
    res.json({
      user: publicUser({ ...account, ...membership }),
      organizations: memberships.map((item) => ({
        id: item.organization_id,
        name: item.organization_name,
        role: item.role
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.post('/auth/logout', async (req, res, next) => {
  try {
    await revokeUserSession(req.cookies?.neurocrop_session);
    res.clearCookie('neurocrop_session', sessionCookieClearOptions());
    res.sendStatus(204);
  } catch (error) {
    next(error);
  }
});

app.get('/auth/me', requireAuth, (req, res) => res.json({ user: req.user }));

app.post('/auth/change-password', requireAuth, async (req, res, next) => {
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '');

  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Current and new passwords are required' } });
  }
  if (newPassword.length < 12) {
    return res.status(400).json({ error: { code: 'WEAK_PASSWORD', message: 'New password must be at least 12 characters' } });
  }
  if (newPassword.length > MAX_PASSWORD_LENGTH || currentPassword.length > MAX_PASSWORD_LENGTH) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: `Passwords must be at most ${MAX_PASSWORD_LENGTH} characters` } });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT password_hash FROM users WHERE id=$1 AND is_active=true FOR UPDATE',
      [req.user.id]
    );
    const account = rows[0];
    if (!account) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Account not found' } });
    }
    if (!verifyUserPassword(currentPassword, account.password_hash)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: { code: 'CURRENT_PASSWORD_INVALID', message: 'Current password is incorrect' } });
    }
    if (verifyUserPassword(newPassword, account.password_hash)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: { code: 'PASSWORD_UNCHANGED', message: 'New password must be different from the current password' } });
    }

    await client.query(
      'UPDATE users SET password_hash=$1, updated_at=now() WHERE id=$2',
      [hashUserPassword(newPassword), req.user.id]
    );
    await client.query(
      `UPDATE auth_sessions SET revoked_at=now()
       WHERE user_id=$1 AND token_hash<>$2 AND revoked_at IS NULL`,
      [req.user.id, hashSessionToken(req.cookies.neurocrop_session)]
    );
    await client.query('COMMIT');
    res.json({ changed: true, otherSessionsRevoked: true });
  } catch (error) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch {}
    }
    next(error);
  } finally {
    client?.release();
  }
});

app.get('/auth/sessions', requireAuth, async (req, res, next) => {
  try {
    const currentTokenHash = hashSessionToken(req.cookies?.neurocrop_session || '');
    const { rows } = await query(
      `SELECT id, organization_id, created_at, last_seen_at, expires_at, token_hash=$2 AS is_current
       FROM auth_sessions
       WHERE user_id=$1 AND revoked_at IS NULL AND expires_at > now()
       ORDER BY is_current DESC, last_seen_at DESC NULLS LAST, created_at DESC`,
      [req.user.id, currentTokenHash]
    );
    res.json({ sessions: rows.map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      expiresAt: row.expires_at,
      current: row.is_current
    })) });
  } catch (error) {
    next(error);
  }
});

app.delete('/auth/sessions/:sessionId', requireAuth, async (req, res, next) => {
  try {
    const currentTokenHash = hashSessionToken(req.cookies?.neurocrop_session || '');
    const { rows } = await query(
      `UPDATE auth_sessions SET revoked_at=now()
       WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND token_hash<>$3
       RETURNING id`,
      [req.params.sessionId, req.user.id, currentTokenHash]
    );
    if (!rows[0]) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Revocable session not found' } });
    }
    res.sendStatus(204);
  } catch (error) {
    next(error);
  }
});

async function latestForNode(devEui) {
  const { rows } = await query(`SELECT * FROM measurements WHERE dev_eui=$1 ORDER BY time DESC LIMIT 1`, [devEui]);
  return rows[0] || null;
}

function readSecretFile(path) {
  try {
    return fs.readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

function chirpstackConfig() {
  return {
    apiUrl: process.env.CHIRPSTACK_API_URL || 'http://chirpstack-rest-api:8090/api',
    token: process.env.CHIRPSTACK_API_TOKEN || readSecretFile('/run/secrets/chirpstack_api_token'),
    applicationId: process.env.CHIRPSTACK_APPLICATION_ID || readSecretFile('/run/secrets/chirpstack_application_id'),
    deviceProfileId: process.env.CHIRPSTACK_DEVICE_PROFILE_ID || readSecretFile('/run/secrets/chirpstack_device_profile_id'),
  };
}

async function chirpstackRequest(path, options = {}) {
  const cfg = chirpstackConfig();
  if (!cfg.token) throw new Error('CHIRPSTACK_API_TOKEN is not configured');

  const response = await fetch(`${cfg.apiUrl}${path}`, {
    ...options,
    signal: options.signal || AbortSignal.timeout(10_000),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.token}`,
      'Grpc-Metadata-Authorization': `Bearer ${cfg.token}`,
      ...(options.headers || {}),
    },
  });

  const body = await response.text();
  if (!response.ok) {
    const err = new Error(body || `ChirpStack API failed with ${response.status}`);
    err.status = response.status;
    err.body = body;
    throw err;
  }

  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

async function getChirpStackDevice(devEui) {
  try {
    return await chirpstackRequest(`/devices/${devEui}`);
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

async function createChirpStackDevice({ devEui, name }) {
  const cfg = chirpstackConfig();
  if (!cfg.applicationId || !cfg.deviceProfileId) {
    throw new Error('ChirpStack applicationId or deviceProfileId is not configured');
  }

  const existing = await getChirpStackDevice(devEui);
  if (existing) return { device: existing, created: false };

  try {
    const device = await chirpstackRequest('/devices', {
      method: 'POST',
      body: JSON.stringify({
        device: {
          applicationId: cfg.applicationId,
          deviceProfileId: cfg.deviceProfileId,
          devEui,
          name,
          description: '',
          isDisabled: false,
          skipFcntCheck: false,
          tags: {},
          variables: {},
        },
      }),
    });
    return { device, created: true };
  } catch (e) {
    const body = String(e.body || e.message || '').toLowerCase();
    if (e.status === 409 || body.includes('already exists') || body.includes('duplicate')) {
      return { device: await getChirpStackDevice(devEui), created: false };
    }
    throw e;
  }
}

async function getChirpStackDeviceKeys(devEui) {
  try {
    return await chirpstackRequest(`/devices/${devEui}/keys`);
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

function normalizeOtaaKey(value) {
  return String(value || '').trim().toLowerCase().replace(/[^0-9a-f]/g, '');
}

function getDefaultOtaaKeys() {
  const appKey = normalizeOtaaKey(
    process.env.DEFAULT_OTAA_APP_KEY || readSecretFile('/run/secrets/default_otaa_app_key')
  );

  if (!/^[0-9a-f]{32}$/.test(appKey)) {
    throw new Error('DEFAULT_OTAA_APP_KEY is not configured');
  }

  return {
    nwkKey: appKey,
    appKey,
    genAppKey: '00000000000000000000000000000000',
  };
}

async function ensureChirpStackDeviceKeys(devEui) {
  const existing = await getChirpStackDeviceKeys(devEui);
  if (existing?.deviceKeys) return existing;

  const keys = getDefaultOtaaKeys();
  return chirpstackRequest(`/devices/${devEui}/keys`, {
    method: 'POST',
    body: JSON.stringify({
      deviceKeys: {
        devEui,
        ...keys,
      },
    }),
  });
}

async function deleteChirpStackDevice(devEui) {
  try {
    return await chirpstackRequest(`/devices/${devEui}`, { method: 'DELETE' });
  } catch (e) {
    const body = String(e.body || e.message || '').toLowerCase();
    if (e.status === 404 || body.includes('not found') || body.includes('does not exist')) {
      return null;
    }
    throw e;
  }
}

app.locals.deleteChirpStackDevice = deleteChirpStackDevice;

function normalizeDevEui(devEui) {
  return String(devEui || '').trim().toLowerCase().replace(/[^0-9a-f]/g, '');
}

function createEntityId(prefix) {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

async function getSectionById(sectionId, organizationId) {
  const { rows } = await query(
    `SELECT s.id, s.organization_id, s.area_id, CASE WHEN s.is_area_default THEN a.name ELSE s.name END AS name, s.crop_profile, a.name AS area_name
     FROM sections s
     LEFT JOIN areas a ON a.id=s.area_id
     WHERE s.id=$1 AND s.organization_id=$2`,
    [sectionId, organizationId]
  );
  return rows[0] || null;
}

async function getSectionDevEuis(sectionId, organizationId, { includeArchived = false } = {}) {
  const { rows } = await query(
    `SELECT dev_eui FROM nodes
     WHERE organization_id=$1 AND section_id=$2
       ${includeArchived ? '' : 'AND archived_at IS NULL'}
     ORDER BY created_at ASC`,
    [organizationId, sectionId]
  );
  return rows.map((row) => normalizeDevEui(row.dev_eui)).filter(Boolean);
}

async function cropProfileExists(profileId, organizationId) {
  const { rows } = await query(
    `SELECT 1 FROM crop_profiles WHERE id=$1 AND organization_id=$2`,
    [profileId, organizationId]
  );
  return Boolean(rows[0]);
}


app.get('/crop-profiles', requireAuth, async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT id, name, hero_name, stage, hint, requires_review, metrics, created_at, updated_at
       FROM crop_profiles
       WHERE organization_id=$1
       ORDER BY created_at ASC`,
      [getOrganizationId(req)]
    );

    res.json({
      profiles: rows.map((row) => ({
        id: row.id,
        name: row.name,
        heroName: row.hero_name,
        stage: row.stage || '',
        hint: row.hint || '',
        requiresReview: Boolean(row.requires_review),
        metrics: row.metrics || {},
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }))
    });
  } catch (e) {
    console.error('[api] /crop-profiles GET:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.post('/simulator/agronomic', requireAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const profileId = String(req.body?.profileId || '').trim();
    const values = req.body?.values;
    const durationMinutes = Number(req.body?.durationMinutes || 1);
    if (!profileId || !values || typeof values !== 'object' || Array.isArray(values)) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Profile and scenario values are required' } });
    }
    const selectedMetrics = Object.keys(values);
    if (selectedMetrics.length < 2 || selectedMetrics.length > 3 || selectedMetrics.some((metricId) => !SIMULATOR_METRICS.includes(metricId))) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Select 2 or 3 supported parameters' } });
    }
    const { rows } = await query(
      `SELECT id, name, metrics FROM crop_profiles WHERE organization_id=$1 AND id=$2 LIMIT 1`,
      [getOrganizationId(req), profileId]
    );
    const profile = rows[0];
    if (!profile) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Crop profile not found' } });
    }
    const result = simulateAgronomicScenario({
      profileId: profile.id,
      profileName: profile.name,
      profileMetrics: profile.metrics || {},
      values,
      durationMinutes
    });
    res.json(result);
  } catch (error) {
    if (/Select between|unsupported parameter|Invalid|Duration must/.test(error.message)) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: error.message } });
    }
    console.error('[api] POST /simulator/agronomic:', error.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
  }
});


app.post('/crop-profiles', requireAuth, requireRole('owner', 'admin', 'grower'), async (req, res) => {
  try {
    const body = req.body || {};
    const id = String(body.id || '').trim().toLowerCase();
    const name = String(body.name || '').trim();
    const heroName = String(body.heroName || '').trim();
    const stage = String(body.stage || '').trim();
    const hint = String(body.hint || '').trim();
    const requiresReview = Boolean(body.requiresReview);
    const metrics = body.metrics && typeof body.metrics === 'object' ? body.metrics : {};

    if (!id) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Profile id is required' } });
    }

    if (!/^[a-z0-9-]+$/.test(id)) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Profile id must contain only lowercase letters, numbers, and hyphens' } });
    }
    if (id === 'default' && name !== 'Default') {
      return res.status(400).json({ error: { code: 'DEFAULT_PROFILE_NAME_PROTECTED', message: 'The Default crop profile must use the name Default' } });
    }

    if (!name || !heroName) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Profile name and heroName are required' } });
    }
    const metricsError = validateCropProfileMetrics(metrics, { allowEmpty: false });
    if (metricsError) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: metricsError } });
    }

    const { rows } = await query(
      `INSERT INTO crop_profiles (
         id, organization_id, name, hero_name, stage, hint, requires_review, metrics, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, now(), now())
       RETURNING id, name, hero_name, stage, hint, requires_review, metrics, created_at, updated_at`,
      [id, getOrganizationId(req), name, heroName, stage, hint, requiresReview, JSON.stringify(metrics)]
    );

    const row = rows[0];
    res.status(201).json({
      profile: {
        id: row.id,
        name: row.name,
        heroName: row.hero_name,
        stage: row.stage || '',
        hint: row.hint || '',
        requiresReview: Boolean(row.requires_review),
        metrics: row.metrics || {},
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }
    });
  } catch (e) {
    console.error('[api] /crop-profiles POST:', e.message);
    if (e.code === '23505') {
      return res.status(409).json({ error: { code: 'PROFILE_EXISTS', message: 'A crop profile with this id already exists' } });
    }
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});


app.patch('/crop-profiles/:id', requireAuth, requireRole('owner', 'admin', 'grower'), async (req, res) => {
  try {
    const profileId = String(req.params.id || '').trim().toLowerCase();
    const body = req.body || {};
    const name = body.name === undefined ? null : String(body.name || '').trim();
    const heroName = body.heroName === undefined ? null : String(body.heroName || '').trim();
    const stage = body.stage === undefined ? null : String(body.stage || '').trim();
    const hint = body.hint === undefined ? null : String(body.hint || '').trim();
    const requiresReview = body.requiresReview === undefined ? null : Boolean(body.requiresReview);
    const metrics = body.metrics === undefined ? null : body.metrics;

    if (!profileId) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Profile id is required' } });
    }
    if (profileId === 'default' && name !== null && name !== 'Default') {
      return res.status(400).json({ error: { code: 'DEFAULT_PROFILE_NAME_PROTECTED', message: 'The Default crop profile name cannot be changed' } });
    }

    if (name === '' || heroName === '') {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Profile name and heroName cannot be empty' } });
    }
    if (metrics !== null) {
      const metricsError = validateCropProfileMetrics(metrics, { allowEmpty: false });
      if (metricsError) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: metricsError } });
      }
    }

    const { rows } = await query(
      `UPDATE crop_profiles
       SET name=COALESCE($3, name),
           hero_name=COALESCE($4, hero_name),
           stage=COALESCE($5, stage),
           hint=COALESCE($6, hint),
           requires_review=COALESCE($7, requires_review),
           metrics=CASE WHEN $8::jsonb IS NULL THEN metrics ELSE metrics || $8::jsonb END,
           updated_at=now()
       WHERE organization_id=$1 AND id=$2
       RETURNING id, name, hero_name, stage, hint, requires_review, metrics, created_at, updated_at`,
      [getOrganizationId(req), profileId, name, heroName, stage, hint, requiresReview, metrics === null ? null : JSON.stringify(metrics)]
    );

    if (!rows[0]) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Crop profile not found' } });
    }

    const row = rows[0];
    res.json({
      profile: {
        id: row.id,
        name: row.name,
        heroName: row.hero_name,
        stage: row.stage || '',
        hint: row.hint || '',
        requiresReview: Boolean(row.requires_review),
        metrics: row.metrics || {},
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }
    });
  } catch (e) {
    console.error('[api] /crop-profiles PATCH:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});


app.post('/crop-profiles/:id/duplicate', requireAuth, requireRole('owner', 'admin', 'grower'), async (req, res) => {
  try {
    const sourceId = String(req.params.id || '').trim().toLowerCase();
    const newId = String(req.body?.id || '').trim().toLowerCase();
    const newName = String(req.body?.name || '').trim();

    if (!sourceId || !newId || !newName) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Source id, new id, and new name are required' } });
    }

    if (!/^[a-z0-9-]+$/.test(newId)) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'New profile id must contain only lowercase letters, numbers, and hyphens' } });
    }

    const { rows: sourceRows } = await query(
      `SELECT id, hero_name, stage, hint, requires_review, metrics
       FROM crop_profiles
       WHERE organization_id=$1 AND id=$2
       LIMIT 1`,
      [getOrganizationId(req), sourceId]
    );

    const source = sourceRows[0];
    if (!source) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Source crop profile not found' } });
    }

    const { rows } = await query(
      `INSERT INTO crop_profiles (
         id, organization_id, name, hero_name, stage, hint, requires_review, metrics, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, now(), now())
       RETURNING id, name, hero_name, stage, hint, requires_review, metrics, created_at, updated_at`,
      [
        newId,
        getOrganizationId(req),
        newName,
        source.hero_name,
        source.stage || '',
        source.hint || '',
        Boolean(source.requires_review),
        JSON.stringify(source.metrics || {})
      ]
    );

    const row = rows[0];
    res.status(201).json({
      profile: {
        id: row.id,
        name: row.name,
        heroName: row.hero_name,
        stage: row.stage || '',
        hint: row.hint || '',
        requiresReview: Boolean(row.requires_review),
        metrics: row.metrics || {},
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }
    });
  } catch (e) {
    console.error('[api] /crop-profiles duplicate:', e.message);
    if (e.code === '23505') {
      return res.status(409).json({ error: { code: 'PROFILE_EXISTS', message: 'A crop profile with this id already exists' } });
    }
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});


app.delete('/crop-profiles/:id', requireAuth, requireRole('owner', 'admin', 'grower'), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const profileId = String(req.params.id || '').trim().toLowerCase();
    const replacementProfileId = String(req.body?.replacementProfileId || '').trim().toLowerCase();
    const organizationId = getOrganizationId(req);

    if (!profileId) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Profile id is required' } });
    }
    if (profileId === 'default') {
      return res.status(409).json({ error: { code: 'DEFAULT_PROFILE_PROTECTED', message: 'The Default crop profile cannot be deleted' } });
    }
    if (replacementProfileId === profileId) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Replacement profile must be different from the deleted profile' } });
    }

    await client.query('BEGIN');
    const sourceResult = await client.query(
      `SELECT id, name, hero_name, stage, hint, requires_review, metrics, created_at, updated_at
       FROM crop_profiles
       WHERE organization_id=$1 AND id=$2
       FOR UPDATE`,
      [organizationId, profileId]
    );
    if (!sourceResult.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Crop profile not found' } });
    }

    const assignedSections = await client.query(
      `SELECT id FROM sections
       WHERE organization_id=$1 AND crop_profile=$2
       FOR UPDATE`,
      [organizationId, profileId]
    );
    const assignedSectionCount = assignedSections.rowCount || 0;

    if (assignedSectionCount > 0 && !replacementProfileId) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: {
          code: 'PROFILE_REPLACEMENT_REQUIRED',
          message: 'Choose a replacement crop profile for the assigned sections',
          assignedSectionCount
        }
      });
    }

    if (replacementProfileId) {
      const replacementResult = await client.query(
        `SELECT 1 FROM crop_profiles
         WHERE organization_id=$1 AND id=$2
         FOR UPDATE`,
        [organizationId, replacementProfileId]
      );
      if (!replacementResult.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: { code: 'INVALID_REPLACEMENT_PROFILE', message: 'Replacement crop profile was not found in this organization' } });
      }
      if (assignedSectionCount > 0) {
        await client.query(
          `UPDATE sections SET crop_profile=$3
           WHERE organization_id=$1 AND crop_profile=$2`,
          [organizationId, profileId, replacementProfileId]
        );
      }
    }

    const { rows } = await client.query(
      `DELETE FROM crop_profiles
       WHERE organization_id=$1 AND id=$2
       RETURNING id, name, hero_name, stage, hint, requires_review, metrics, created_at, updated_at`,
      [organizationId, profileId]
    );
    await client.query('COMMIT');

    const row = rows[0];
    res.json({
      deleted: true,
      reassignedSections: assignedSectionCount,
      replacementProfileId: replacementProfileId || null,
      profile: {
        id: row.id,
        name: row.name,
        heroName: row.hero_name,
        stage: row.stage || '',
        hint: row.hint || '',
        requiresReview: Boolean(row.requires_review),
        metrics: row.metrics || {},
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }
    });
  } catch (e) {
    await client?.query('ROLLBACK').catch(() => {});
    console.error('[api] /crop-profiles DELETE:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  } finally {
    client?.release();
  }
});

app.get('/dashboard', requireAuth, async (req, res) => {
  const timing = createServerTiming();
  timing.add('auth', req.authDurationMs, 'session');
  try {
    const organizationId = getOrganizationId(req);
    const [areasResult, sectionsResult, nodesResult, profilesResult, measurementsResult, sensorConfigsResult] = await Promise.all([
      query(
        `SELECT a.id, a.name, a.map_enabled,
                EXISTS (
                  SELECT 1 FROM greenhouse_maps gm
                  WHERE gm.organization_id=a.organization_id AND gm.area_id=a.id
                ) AS map_configured
         FROM areas a
         WHERE a.organization_id=$1
         ORDER BY a.created_at ASC`,
        [organizationId]
      ),
      query(
        `SELECT id, area_id, name, crop_profile, is_area_default FROM sections
         WHERE organization_id=$1 ORDER BY created_at ASC`,
        [organizationId]
      ),
      query(
        `SELECT dev_eui, section_id, name, node_type, created_at, last_seen,
                last_received_at, last_battery_mv, last_battery_percent,
                last_firmware_version, last_profile, last_rssi, last_snr,
                last_spreading_factor, last_sensor_presence,
                last_error_flags, last_error_counters
         FROM nodes WHERE organization_id=$1 AND archived_at IS NULL ORDER BY created_at ASC`,
        [organizationId]
      ),
      query(`SELECT id, metrics FROM crop_profiles WHERE organization_id=$1`, [organizationId]),
      query(
        `SELECT latest.*
         FROM nodes n
         JOIN LATERAL (
           SELECT m.* FROM measurements m
           WHERE m.dev_eui=n.dev_eui
           ORDER BY m.time DESC
           LIMIT 1
         ) latest ON TRUE
         WHERE n.organization_id=$1 AND n.archived_at IS NULL
         ORDER BY n.created_at ASC`,
        [organizationId]
      ),
      query(
        `SELECT node_dev_eui, port, use_for_section_score
         FROM node_sensor_configs
         WHERE organization_id=$1`,
        [organizationId]
      )
    ]);
    timing.mark('db', 'dashboard queries');

    const sectionsByArea = new Map();
    for (const section of sectionsResult.rows) {
      if (!section.area_id) continue;
      if (!sectionsByArea.has(section.area_id)) sectionsByArea.set(section.area_id, []);
      sectionsByArea.get(section.area_id).push(section);
    }
    const nodesBySection = new Map();
    for (const node of nodesResult.rows) {
      if (!node.section_id) continue;
      if (!nodesBySection.has(node.section_id)) nodesBySection.set(node.section_id, []);
      nodesBySection.get(node.section_id).push(node);
    }
    const metricsByProfile = new Map(profilesResult.rows.map((row) => [row.id, row.metrics || {}]));
    const latestByDevEui = new Map(
      measurementsResult.rows.map((row) => [normalizeDevEui(row.dev_eui), row])
    );
    const sensorConfigs = sensorConfigsByNode(sensorConfigsResult.rows);

    const sites = areasResult.rows.map((area) => {
      const areaSections=sectionsByArea.get(area.id) || [];
      const zones = areaSections.filter(s=>!s.is_area_default || nodesBySection.has(s.id) || areaSections.length===1).map((section) => {
        const nodeRows = nodesBySection.get(section.id) || [];
        const latestMeasurements = nodeRows.map((node) => {
          const devEui = normalizeDevEui(node.dev_eui);
          return measurementForSectionEvaluation(latestByDevEui.get(devEui) || null, sensorConfigs.get(devEui));
        });
        const batteryNodes = nodeRows.map((node, index) => {
          const devEui = normalizeDevEui(node.dev_eui);
          const m = latestMeasurements[index];
          const lastSeen = node.last_received_at || node.last_seen || m?.time || null;
          const profile = node.last_profile || m?.profile || null;
          const transportStatus = statusFromMeasurementTime(lastSeen, Date.now(), expectedUplinkIntervalSec(profile));
          return {
            id: node.name || devEui,
            name: node.name || devEui,
            devEui,
            level: node.last_battery_percent ?? m?.battery_percent ?? null,
            active: transportStatus !== 'offline',
            lastSeen,
            batteryMv: node.last_battery_mv ?? m?.battery_mv ?? null,
            firmwareVersion: node.last_firmware_version || m?.raw_object?.firmware_version || null,
            profile,
            rssi: node.last_rssi ?? m?.rssi ?? null,
            snr: node.last_snr ?? m?.snr ?? null,
            spreadingFactor: node.last_spreading_factor ?? m?.spreading_factor ?? null,
            sensorPresence: node.last_sensor_presence || null,
            errorFlags: node.last_error_flags || null,
            errorCounters: node.last_error_counters || null,
            health: buildNodeHealth({
              transportStatus,
              errorFlags: node.last_error_flags,
              errorCounters: node.last_error_counters
            })
          };
        });
        const profileMetrics = metricsByProfile.get(section.crop_profile) || {};
        const sectionState = buildSectionDashboardState(nodeRows, latestMeasurements, profileMetrics);
        return {
          id: section.id,
          name: section.is_area_default ? area.name : section.name,
          isAreaDefault: !!section.is_area_default,
          profile: section.crop_profile || null,
          score: section.crop_profile ? sectionState.score : null,
          conditionStatus: section.crop_profile ? sectionState.conditionStatus : 'unknown',
          mainDriver: section.crop_profile ? sectionState.mainDriver : null,
          mainCondition: section.crop_profile ? sectionState.mainCondition : null,
          scoreGroups: section.crop_profile ? sectionState.scoreGroups : [],
          scoreModelVersion: sectionState.scoreModelVersion,
          coverage: sectionState.coverage,
          nodeSummary: sectionState.nodeSummary,
          computedAt: sectionState.computedAt,
          sensorCount: nodeRows.length,
          batteryNodes,
          availableMetrics: sectionState.availableMetrics,
          configuredMetrics: section.crop_profile ? sectionState.configuredMetrics : []
        };
      });
      return {
        id: area.id,
        name: area.name,
        mapEnabled: Boolean(area.map_enabled),
        mapConfigured: Boolean(area.map_configured),
        zones
      };
    });

    timing.mark('compute', 'dashboard model');
    timing.apply(res);
    res.json({ sites });
  } catch (e) {
    console.error('[api] /dashboard:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.get('/areas', requireAuth, async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT a.id, a.name, a.kind, a.location, a.map_enabled, a.created_at,
        EXISTS (
          SELECT 1 FROM greenhouse_maps gm
          WHERE gm.organization_id=a.organization_id AND gm.area_id=a.id
        ) AS map_configured,
        COUNT(DISTINCT s.id) FILTER (WHERE NOT s.is_area_default)::int AS sections,
        (SELECT d.crop_profile FROM sections d WHERE d.organization_id=a.organization_id AND d.area_id=a.id AND d.is_area_default) AS crop_profile,
        COUNT(DISTINCT n.dev_eui)::int AS nodes
       FROM areas a
       LEFT JOIN sections s ON s.area_id=a.id
       LEFT JOIN nodes n ON n.area_id=a.id AND n.archived_at IS NULL
       WHERE a.organization_id=$1
       GROUP BY a.id
       ORDER BY a.created_at ASC`,
      [getOrganizationId(req)]
    );
    res.json({ areas: rows });
  } catch (e) {
    console.error('[api] /areas:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.post('/areas', requireAuth, requireRole('owner', 'admin', 'grower'), async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const kind = String(req.body?.kind || 'Growing area').trim();
  const location = String(req.body?.location || '').trim();
  if (!name) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Area name is required' } });
  if (name.length > 120 || kind.length > 80 || location.length > 180) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Area details are too long' } });

  try {
    const id = createEntityId('area');
    const { rows } = await query(
      `INSERT INTO areas (id, organization_id, name, kind, location)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, organization_id, name, kind, location, map_enabled, created_at`,
      [id, getOrganizationId(req), name, kind || 'Growing area', location]
    );
    res.status(201).json({ area: rows[0] });
  } catch (e) {
    console.error('[api] POST /areas:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.patch('/areas/:areaId', requireAuth, requireRole('owner', 'admin', 'grower'), async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const kind = req.body?.kind === undefined ? null : String(req.body.kind).trim();
  const location = req.body?.location === undefined ? null : String(req.body.location).trim();
  if (!name) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Area name is required' } });
  if (name.length > 120 || (kind !== null && kind.length > 80) || (location !== null && location.length > 180)) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Area details are too long' } });

  try {
    const { rows } = await query(
      `UPDATE areas
       SET name=$1,
           kind=COALESCE(NULLIF($2, ''), kind),
           location=COALESCE($3, location)
       WHERE id=$4 AND organization_id=$5
       RETURNING id, organization_id, name, kind, location, map_enabled, created_at`,
      [name, kind, location, req.params.areaId, getOrganizationId(req)]
    );
    if (!rows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Area not found' } });
    res.json({ area: rows[0] });
  } catch (e) {
    console.error('[api] PATCH /areas/:areaId:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.patch('/areas/:areaId/map-status', requireAuth, requireRole('owner', 'admin', 'grower'), async (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'enabled must be a boolean' } });
  }
  try {
    const organizationId = getOrganizationId(req);
    const { rows } = await query(
      `UPDATE areas a
       SET map_enabled=$1
       WHERE a.id=$2 AND a.organization_id=$3
       RETURNING a.id, a.name, a.map_enabled,
         EXISTS (
           SELECT 1 FROM greenhouse_maps gm
           WHERE gm.organization_id=a.organization_id AND gm.area_id=a.id
         ) AS map_configured`,
      [req.body.enabled, req.params.areaId, organizationId]
    );
    if (!rows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Area not found' } });
    res.json({
      area: {
        id: rows[0].id,
        name: rows[0].name,
        mapEnabled: Boolean(rows[0].map_enabled),
        mapConfigured: Boolean(rows[0].map_configured)
      }
    });
  } catch (e) {
    console.error('[api] PATCH /areas/:areaId/map-status:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.delete('/areas/:areaId', requireAuth, requireRole('owner', 'admin', 'grower'), async (req, res) => {
  const organizationId = getOrganizationId(req);
  const keepSections = String(req.query.keepSections || '').toLowerCase() === 'true';
  let client;

  try {
    client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: areaRows } = await client.query(
      `SELECT id, name FROM areas WHERE id=$1 AND organization_id=$2`,
      [req.params.areaId, organizationId]
      );
      if (!areaRows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Area not found' } });
      }

      const { rows: childRows } = await client.query(
      `SELECT COUNT(*)::int AS count FROM sections WHERE organization_id=$1 AND area_id=$2 AND NOT is_area_default`,
      [organizationId, req.params.areaId]
      );
      const sectionCount = childRows[0]?.count || 0;

      const { rowCount: unassignedNodeCount } = await client.query(
      `UPDATE nodes
       SET area_id=NULL, section_id=NULL
       WHERE organization_id=$1
         AND (
           area_id=$2
           OR section_id IN (
             SELECT id FROM sections WHERE organization_id=$1 AND area_id=$2
           )
         )`,
      [organizationId, req.params.areaId]
      );

      if (keepSections) {
        await client.query(
        `UPDATE sections SET area_id=NULL WHERE organization_id=$1 AND area_id=$2`,
        [organizationId, req.params.areaId]
        );
      } else {
        await client.query(
        `DELETE FROM sections WHERE organization_id=$1 AND area_id=$2`,
        [organizationId, req.params.areaId]
        );
      }

      const { rows } = await client.query(
      `DELETE FROM areas WHERE id=$1 AND organization_id=$2 RETURNING id, name`,
      [req.params.areaId, organizationId]
      );
      await client.query('COMMIT');
      res.json({
        deleted: Boolean(rows[0]),
        area: rows[0] || null,
        sections: { affected: sectionCount, keptUnassigned: keepSections },
        nodes: { unassigned: unassignedNodeCount }
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client?.release();
    }
  } catch (e) {
    console.error('[api] DELETE /areas/:areaId:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.get('/sections', requireAuth, async (req, res) => {
  try {
    const params = [getOrganizationId(req)];
    let where = 's.organization_id=$1';
    if (req.query.areaId) {
      params.push(String(req.query.areaId));
      where += ` AND s.area_id=$${params.length}`;
    }

    const { rows } = await query(
      `SELECT s.id, CASE WHEN s.is_area_default THEN a.name ELSE s.name END AS name, s.area_id, a.name AS area_name, s.crop_profile, s.is_area_default, s.inherit_area_profile, s.created_at,
        COUNT(n.dev_eui)::int AS nodes
       FROM sections s
       LEFT JOIN areas a ON a.id=s.area_id AND a.organization_id=s.organization_id
       LEFT JOIN nodes n ON n.section_id=s.id AND n.organization_id=s.organization_id AND n.archived_at IS NULL
       WHERE ${where}
       GROUP BY s.id, a.name
       ORDER BY s.created_at ASC`,
      params
    );
    res.json({ sections: rows });
  } catch (e) {
    console.error('[api] /sections:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.post('/sections', requireAuth, requireRole('owner', 'admin', 'grower'), async (req, res) => {
  const areaId = String(req.body?.areaId || '').trim();
  const name = String(req.body?.name || '').trim();
  const inheritAreaProfile=!req.body?.cropProfile;
  let cropProfile=inheritAreaProfile ? null : String(req.body.cropProfile).trim();

  if (!areaId || !name) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Area and section name are required' } });

  try {
    const { rows: areaRows } = await query(
      `SELECT id FROM areas WHERE id=$1 AND organization_id=$2`,
      [areaId, getOrganizationId(req)]
    );
    if (!areaRows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Area not found' } });
    if(inheritAreaProfile)cropProfile=(await resolveNodeAssignment({query},getOrganizationId(req),{areaId}))?.crop_profile || null;
    if (cropProfile && !await cropProfileExists(cropProfile, getOrganizationId(req))) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Unknown crop profile' } });
    }

    const id = createEntityId('section');
    const { rows } = await query(
      `INSERT INTO sections (id, organization_id, area_id, name, crop_profile, inherit_area_profile)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, organization_id, area_id, name, crop_profile, created_at`,
      [id, getOrganizationId(req), areaId, name, cropProfile, inheritAreaProfile]
    );
    res.status(201).json({ section: rows[0] });
  } catch (e) {
    console.error('[api] POST /sections:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.patch('/sections/:sectionId', requireAuth, requireRole('owner', 'admin', 'grower'), async (req, res) => {
  const areaId = String(req.body?.areaId || '').trim();
  const name = String(req.body?.name || '').trim();
  const profileProvided=Object.hasOwn(req.body || {},'cropProfile') || Object.hasOwn(req.body || {},'profile');
  const inherit=profileProvided && !req.body.cropProfile && !req.body.profile;
  let cropProfile=String(req.body?.cropProfile || req.body?.profile || '').trim() || null;

  if (!areaId || !name) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Area and section name are required' } });

  const organizationId = getOrganizationId(req);
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const targetScope=await resolveNodeAssignment(client,organizationId,{areaId},{lock:'share'});
    if(!targetScope){await client.query('ROLLBACK');return res.status(404).json({error:{code:'NOT_FOUND',message:'Area not found'}});}
    const current=await client.query('SELECT is_area_default FROM sections WHERE organization_id=$1 AND id=$2 FOR UPDATE',[organizationId,req.params.sectionId]);
    if(current.rows[0]?.is_area_default){await client.query('ROLLBACK');return res.status(409).json({error:{code:'AREA_SCOPE_PROTECTED',message:'Use Area settings to edit the Area profile'}});}
    const { rows: areaRows } = await client.query(
      `SELECT id FROM areas WHERE id=$1 AND organization_id=$2`,
      [areaId, organizationId]
    );
    if (!areaRows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Area not found' } });
    }
    if (cropProfile) {
      const { rows: profileRows } = await client.query(
        `SELECT 1 FROM crop_profiles WHERE id=$1 AND organization_id=$2`,
        [cropProfile, organizationId]
      );
      if (!profileRows[0]) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Unknown crop profile' } });
      }
    }

    if(inherit)cropProfile=(await resolveNodeAssignment(client,organizationId,{areaId}))?.crop_profile || null;
    const { rows } = await client.query(
      `UPDATE sections
       SET area_id=$1, name=$2, crop_profile=CASE WHEN $6::boolean THEN $3::text ELSE crop_profile END, inherit_area_profile=CASE WHEN $6::boolean THEN $7::boolean ELSE inherit_area_profile END
       WHERE id=$4 AND organization_id=$5
       RETURNING id, organization_id, area_id, name, crop_profile, created_at`,
      [areaId, name, cropProfile, req.params.sectionId, organizationId, profileProvided, inherit]
    );
    if (!rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Section not found' } });
    }
    await client.query(
      `UPDATE nodes SET area_id=$1 WHERE organization_id=$2 AND section_id=$3 AND archived_at IS NULL`,
      [areaId, organizationId, req.params.sectionId]
    );
    await client.query('COMMIT');
    res.json({ section: rows[0] });
  } catch (e) {
    await client?.query('ROLLBACK').catch(() => {});
    console.error('[api] PATCH /sections/:sectionId:', e.message);
    sendInternalError(res, 'DB_ERROR');
  } finally {
    client?.release();
  }
});

app.delete('/sections/:sectionId', requireAuth, requireRole('owner', 'admin', 'grower'), async (req, res) => {
  try {
    const scope=await query('SELECT is_area_default FROM sections WHERE organization_id=$1 AND id=$2',[getOrganizationId(req),req.params.sectionId]);
    if(scope.rows[0]?.is_area_default)return res.status(409).json({error:{code:'AREA_SCOPE_PROTECTED',message:'The default Area scope cannot be deleted separately'}});
    const { rows: nodeRows } = await query(
      `SELECT COUNT(*)::int AS count FROM nodes WHERE organization_id=$1 AND section_id=$2 AND archived_at IS NULL`,
      [getOrganizationId(req), req.params.sectionId]
    );
    if (nodeRows[0]?.count > 0) {
      return res.status(409).json({ error: { code: 'SECTION_NOT_EMPTY', message: 'Move or delete nodes before deleting this section' } });
    }

    const { rows } = await query(
      `DELETE FROM sections WHERE id=$1 AND organization_id=$2 RETURNING id, name`,
      [req.params.sectionId, getOrganizationId(req)]
    );
    res.json({ deleted: Boolean(rows[0]), section: rows[0] || null });
  } catch (e) {
    console.error('[api] DELETE /sections/:sectionId:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

function medianValue(values) {
  const sorted = values.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function measurementMetricValue(measurement, metric) {
  if (metric === 'vpd') return calcVPD(measurement?.temperature, measurement?.humidity);
  return measurement?.[METRIC_TO_COLUMN[metric]];
}

function measurementReportsMetric(measurement, metric) {
  if (metric === 'batteryLevel') return true;
  const sensorKey = METRIC_SENSOR_KEYS[metric];
  if (!sensorKey) return false;
  if (!sensorHasNewMeasurement(measurement?.raw_object?.sensors?.[sensorKey])) return false;

  const presence = normalizeTelemetryBoolean(measurement?.raw_object?.sensors?.[sensorKey]?.present);
  if (presence !== null) return presence;

  // Firmware predating sensor-presence metadata is still valid when its
  // persisted measurement is numeric. Explicit present=false always wins.
  return normalizeTelemetryNumber(measurementMetricValue(measurement, metric)) !== null;
}

function publicActionFeedback(row) {
  if (!row) return null;
  return {
    id: row.id,
    actionId: row.action_id,
    status: row.status,
    note: row.note || '',
    executionDetails: row.execution_details || null,
    createdBy: row.created_by || null,
    createdAt: row.created_at
  };
}

function publicActionAssignment(row) {
  if (!row) return null;
  return {
    id: row.id,
    assignedTo: row.assigned_to,
    assignedToName: row.assigned_to_name || null,
    assignedBy: row.assigned_by || null,
    assignedByName: row.assigned_by_name || null,
    priority: row.priority,
    dueAt: row.due_at,
    updatedAt: row.updated_at
  };
}

function medianMeasurementWindow(measurements = []) {
  if (!measurements.length) return null;
  const result = {
    time: measurements.map((measurement) => measurement?.time).filter(Boolean)
      .sort((left, right) => new Date(right) - new Date(left))[0] || null
  };
  for (const column of new Set(Object.values(METRIC_TO_COLUMN))) {
    const values = measurements.map((measurement) => normalizeTelemetryNumber(measurement?.[column]))
      .filter((value) => value !== null);
    const value = medianValue(values);
    result[column] = value;
  }
  return result;
}

function metricSeriesSnapshot(measurements, metricId) {
  const buckets = new Map();
  for (const measurement of measurements) {
    if (!measurementReportsMetric(measurement, metricId)) continue;
    const value = metricId === 'vpd'
      ? calcVPD(measurement.temperature, measurement.humidity)
      : measurement[METRIC_TO_COLUMN[metricId]];
    const observedAtMs = new Date(measurement.time || 0).getTime();
    const numericValue = normalizeTelemetryNumber(value);
    if (numericValue === null || !Number.isFinite(observedAtMs)) continue;
    const bucket = Math.floor(observedAtMs / (5 * 60_000));
    if (!buckets.has(bucket)) buckets.set(bucket, { values: [], observedAt: measurement.time });
    const entry = buckets.get(bucket);
    entry.values.push(numericValue);
    if (new Date(measurement.time) > new Date(entry.observedAt)) entry.observedAt = measurement.time;
  }
  return {
    samples: [...buckets.values()]
      .map((entry) => ({ value: medianValue(entry.values), observedAt: entry.observedAt }))
      .filter((sample) => sample.value !== null)
      .sort((left, right) => new Date(left.observedAt) - new Date(right.observedAt))
  };
}

function uniformitySeriesSnapshot(measurements, metricId) {
  const buckets = new Map();
  for (const measurement of measurements) {
    if (!measurementReportsMetric(measurement, metricId)) continue;
    const value = metricId === 'vpd'
      ? calcVPD(measurement.temperature, measurement.humidity)
      : measurement[METRIC_TO_COLUMN[metricId]];
    const observedAtMs = new Date(measurement.time || 0).getTime();
    const numericValue = normalizeTelemetryNumber(value);
    if (numericValue === null || !Number.isFinite(observedAtMs)) continue;
    const bucket = Math.floor(observedAtMs / (15 * 60_000));
    if (!buckets.has(bucket)) buckets.set(bucket, { byNode: new Map(), observedAt: measurement.time });
    const entry = buckets.get(bucket);
    entry.byNode.set(normalizeDevEui(measurement.dev_eui), numericValue);
    if (new Date(measurement.time) > new Date(entry.observedAt)) entry.observedAt = measurement.time;
  }
  return {
    samples: [...buckets.values()]
      .filter((entry) => entry.byNode.size >= 2)
      .map((entry) => {
        const values = [...entry.byNode.values()];
        return {
          value: Math.max(...values) - Math.min(...values),
          observedAt: entry.observedAt
        };
      })
      .sort((left, right) => new Date(left.observedAt) - new Date(right.observedAt))
  };
}

async function synchronizeCropRiskEpisodes(organizationId, risks, sectionIds) {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    for (const risk of risks) {
      if (risk.riskKind === 'uniformity' && risk.triggered === false) {
        await client.query(
          `UPDATE crop_risk_episodes
           SET last_detected_at=now(),
               previous_deviation=current_deviation,
               current_deviation=$3
           WHERE organization_id=$1 AND risk_id=$2 AND active=true`,
          [
            organizationId,
            String(risk.id),
            Number.isFinite(Number(risk.deviation)) ? Number(risk.deviation) : null
          ]
        );
        continue;
      }
      await client.query(
        `INSERT INTO crop_risk_episodes AS current (
           organization_id, risk_id, section_id, metric_id, risk_kind,
           active, first_detected_at, last_detected_at, current_deviation
         ) VALUES ($1,$2,$3,$4,$5,true,now(),now(),$6)
         ON CONFLICT (organization_id, risk_id) DO UPDATE SET
           section_id=EXCLUDED.section_id,
           metric_id=EXCLUDED.metric_id,
           risk_kind=EXCLUDED.risk_kind,
           active=true,
           first_detected_at=CASE WHEN current.active THEN current.first_detected_at ELSE now() END,
           last_detected_at=now(),
           resolved_at=NULL,
           previous_deviation=CASE
             WHEN current.active THEN current.current_deviation
             ELSE NULL
           END,
           current_deviation=EXCLUDED.current_deviation`,
        [
          organizationId,
          String(risk.id),
          String(risk.sectionId),
          String(risk.metricId),
          String(risk.riskKind || 'target-deviation'),
          Number.isFinite(Number(risk.deviation)) ? Number(risk.deviation) : null
        ]
      );
    }
    const riskIds = risks.map((risk) => String(risk.id));
    await client.query(
      `UPDATE crop_risk_episodes
       SET active=false, resolved_at=now(), last_detected_at=now()
       WHERE organization_id=$1
         AND active=true
         AND section_id=ANY($2::text[])
         AND NOT (risk_id=ANY($3::text[]))`,
      [organizationId, sectionIds, riskIds]
    );
    const { rows } = await client.query(
      `SELECT risk_id, first_detected_at, previous_deviation, current_deviation
       FROM crop_risk_episodes
       WHERE organization_id=$1 AND active=true AND risk_id=ANY($2::text[])`,
      [organizationId, riskIds]
    );
    await client.query('COMMIT');
    return new Map(rows.map((row) => [row.risk_id, row]));
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client?.release();
  }
}

async function loadCurrentRiskSnapshots(organizationId, requestedSectionId = '', timing = { mark() {} }, temperatureHistory = false) {
    const [sectionsResult, nodesResult, profilesResult, measurementsResult, recentMeasurementsResult, sensorConfigsResult] = await Promise.all([
      query(
        `SELECT s.id, s.area_id, CASE WHEN s.is_area_default THEN a.name ELSE s.name END AS name, s.crop_profile, a.name AS area_name
         FROM sections s
         LEFT JOIN areas a ON a.id=s.area_id
         WHERE s.organization_id=$1
         ORDER BY s.created_at ASC`,
        [organizationId]
      ),
      query(
        `SELECT dev_eui, name, section_id, last_seen, last_received_at, last_sensor_presence
         FROM nodes WHERE organization_id=$1 AND archived_at IS NULL ORDER BY created_at ASC`,
        [organizationId]
      ),
      query(`SELECT id, metrics FROM crop_profiles WHERE organization_id=$1`, [organizationId]),
      query(
        `SELECT latest.*
         FROM nodes n
         JOIN LATERAL (
           SELECT m.* FROM measurements m
           WHERE m.dev_eui=n.dev_eui
           ORDER BY m.time DESC
           LIMIT 1
         ) latest ON TRUE
         WHERE n.organization_id=$1 AND n.archived_at IS NULL
         ORDER BY n.created_at ASC`,
        [organizationId]
      ),
      query(
        `SELECT recent.*
         FROM nodes n
         JOIN LATERAL (
           SELECT m.* FROM measurements m
           WHERE m.dev_eui=n.dev_eui
             AND (m.time >= now() - interval '20 minutes'
               OR ($2::boolean AND m.time >= now() - interval '30 minutes'))
           ORDER BY m.time DESC
           LIMIT 30
         ) recent ON TRUE
         WHERE n.organization_id=$1 AND n.archived_at IS NULL
         ORDER BY n.created_at ASC, recent.time ASC`,
        [organizationId, temperatureHistory]
      ),
      query(
        `SELECT node_dev_eui, port, use_for_section_score
         FROM node_sensor_configs
         WHERE organization_id=$1`,
        [organizationId]
      )
    ]);
    timing.mark('db', 'action source queries');

    const sections = requestedSectionId
      ? sectionsResult.rows.filter((section) => section.id === requestedSectionId)
      : sectionsResult.rows;
    if (requestedSectionId && sections.length === 0) {
      throw Object.assign(new Error('Unknown sectionId'), { status: 404 });
    }

    const nodesBySection = new Map();
    for (const node of nodesResult.rows) {
      if (!node.section_id) continue;
      if (!nodesBySection.has(node.section_id)) nodesBySection.set(node.section_id, []);
      nodesBySection.get(node.section_id).push(node);
    }
    const profileMetricsById = new Map(profilesResult.rows.map((row) => [row.id, row.metrics || {}]));
    const latestByDevEui = new Map(
      measurementsResult.rows.map((row) => [normalizeDevEui(row.dev_eui), row])
    );
    const sensorConfigs = sensorConfigsByNode(sensorConfigsResult.rows);
    const recentMeasurementsByDevEui = new Map();
    for (const measurement of recentMeasurementsResult.rows) {
      const devEui = normalizeDevEui(measurement.dev_eui);
      if (!recentMeasurementsByDevEui.has(devEui)) recentMeasurementsByDevEui.set(devEui, []);
      recentMeasurementsByDevEui.get(devEui).push(
        measurementForSectionEvaluation(measurement, sensorConfigs.get(devEui))
      );
    }

    const snapshots = sections.map((section) => {
      const nodeRows = nodesBySection.get(section.id) || [];
      const measurements = nodeRows.map((node) => {
        const devEui = normalizeDevEui(node.dev_eui);
        return measurementForSectionEvaluation(latestByDevEui.get(devEui) || null, sensorConfigs.get(devEui));
      });
      const uniformityMeasurements = nodeRows.map((node, index) => {
        const recent = recentMeasurementsByDevEui.get(normalizeDevEui(node.dev_eui)) || [];
        return medianMeasurementWindow(recent) || measurements[index];
      });
      const profileMetrics = profileMetricsById.get(section.crop_profile) || {};
      const current = buildCurrentMetricEvaluations(nodeRows, measurements, profileMetrics);
      const observedAtByMetric = Object.fromEntries(current.evaluations.map((evaluation) => {
        const times = current.currentMeasurements
          .filter((measurement) => measurementReportsMetric(measurement, evaluation.metricId))
          .map((measurement) => measurement.time)
          .filter(Boolean)
          .sort((left, right) => new Date(right) - new Date(left));
        return [evaluation.metricId, times[0] || null];
      }));

      return {
        section,
        nodes: nodeRows,
        measurements,
        uniformityMeasurements,
        recentMeasurements: nodeRows.flatMap(node => recentMeasurementsByDevEui.get(normalizeDevEui(node.dev_eui)) || []),
        nodeStatuses: current.statuses,
        profileMetrics,
        scoreRules: current.scoreRules,
        evaluations: section.crop_profile ? current.evaluations : [],
        observedAtByMetric,
        latestReceivedAt: measurements.map((measurement) => measurement?.time).filter(Boolean)
          .sort((left, right) => new Date(right) - new Date(left))[0] || null,
        reportingNodes: current.statuses.filter((status) => status === 'live' || status === 'delayed').length,
        registeredNodes: nodeRows.length
      };
    });

    return { snapshots, sections };
}

async function evaluateCurrentCropRisks(organizationId, requestedSectionId = '', synchronize = false, timing = { mark() {} }) {
    const { snapshots, sections } = await loadCurrentRiskSnapshots(organizationId, requestedSectionId, timing);

    // Overview filters by Area client-side, so return enough checks for every
    // Section instead of allowing the first three critical Sections to hide
    // valid Watch checks in another Area.
    const recommendedActions = buildTodayActions(snapshots, {
      limit: Math.min(100, Math.max(3, snapshots.length * 2))
    });
    const provisionalRisks = buildCropRisks(recommendedActions, snapshots);
    timing.mark('compute', 'action evaluation');
    const episodes = synchronize
      ? await synchronizeCropRiskEpisodes(organizationId, provisionalRisks, sections.map(section => String(section.id)))
      : new Map((await query('SELECT risk_id, first_detected_at, previous_deviation, current_deviation FROM crop_risk_episodes WHERE organization_id=$1 AND active=true', [organizationId])).rows.map(row => [row.risk_id, row]));
    timing.mark('sync', 'risk lifecycle');
    const actions = buildCropRisks(recommendedActions, snapshots, episodes);
    return actions;
}

app.get('/actions/today', requireAuth, async (req, res) => {
  const timing = createServerTiming();
  timing.add('auth', req.authDurationMs, 'session');
  try {
    res.set('Cache-Control', 'no-store');
    const organizationId = getOrganizationId(req);
    const requestedSectionId = String(req.query.sectionId || '').trim();
    const actions = await evaluateCurrentCropRisks(organizationId, requestedSectionId, false, timing);
    const actionIds = actions.map((action) => action.id);
    let feedbackByActionId = new Map();
    let assignmentByActionId = new Map();
    if (actionIds.length > 0) {
      const [feedbackResult, assignmentResult] = await Promise.all([
        query(
          `SELECT DISTINCT ON (action_id)
                  id, action_id, status, note, execution_details, action_payload, created_by, created_at
           FROM action_feedback
           WHERE organization_id=$1 AND action_id=ANY($2::text[])
           ORDER BY action_id, created_at DESC`,
          [organizationId, actionIds]
        ),
        query(
          `SELECT aa.id, aa.action_id, aa.assigned_to, aa.assigned_by, aa.priority,
                  aa.due_at, aa.updated_at, assignee.display_name AS assigned_to_name,
                  assigner.display_name AS assigned_by_name
           FROM action_assignments aa
           JOIN users assignee ON assignee.id=aa.assigned_to AND assignee.is_active=true
           LEFT JOIN users assigner ON assigner.id=aa.assigned_by
           WHERE aa.organization_id=$1 AND aa.action_id=ANY($2::text[]) AND aa.active=true`,
          [organizationId, actionIds]
        )
      ]);
      feedbackByActionId = new Map(feedbackResult.rows.map((row) => [row.action_id, row]));
      assignmentByActionId = new Map(assignmentResult.rows.map((row) => [row.action_id, row]));
    }
    timing.mark('workflow', 'feedback and assignments');

    timing.apply(res);
    res.json({
      generatedAt: new Date().toISOString(),
      sectionId: requestedSectionId || null,
      actions: actions.map((action) => {
        const feedback = feedbackByActionId.get(action.id);
        const verificationPolicy = getActionVerificationPolicy(action.metricId);
        const feedbackCreatedAt = new Date(feedback?.created_at || 0).getTime();
        const completedVerificationEndsAt = feedbackCreatedAt + verificationPolicy.windowMinutes * 60_000;
        const feedbackMatchesReading = feedback
          && (feedback.status === 'in_progress'
            || (feedback.status === 'completed' && Date.now() <= completedVerificationEndsAt)
            || !action.observedAt
            || new Date(feedback.created_at) >= new Date(action.observedAt));
        return {
          ...action,
          assignment: publicActionAssignment(assignmentByActionId.get(action.id)),
          feedback: feedbackMatchesReading ? publicActionFeedback(feedback) : null,
          workflowAction: feedbackMatchesReading && feedback?.status === 'in_progress'
            ? feedback.action_payload || null
            : null
        };
      })
    });
  } catch (e) {
    console.error('[api] /actions/today:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

// The first end-to-end Area workflow deliberately reuses action_feedback:
// work and its frozen evidence survive normal readings, reloads and new visits.
app.get('/actions/temperature', requireAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const organizationId = getOrganizationId(req);
    const [{ snapshots }, { rows: records }] = await Promise.all([
      loadCurrentRiskSnapshots(organizationId, '', undefined, true),
      query(`SELECT * FROM (
        SELECT DISTINCT ON (af.action_id) af.*, a.id AS area_id,
               a.name AS area_name, u.display_name AS created_by_name
        FROM action_feedback af
        JOIN sections s ON s.id=af.section_id AND s.organization_id=af.organization_id
        JOIN areas a ON a.id=s.area_id AND a.organization_id=af.organization_id
        LEFT JOIN users u ON u.id=af.created_by
        WHERE af.organization_id=$1 AND af.action_payload->>'scenario'=$2
        ORDER BY af.action_id, af.created_at DESC
      ) recent WHERE status='in_progress' OR created_at>=now()-INTERVAL '7 days'
      ORDER BY created_at DESC LIMIT 100`, [organizationId, AREA_TEMPERATURE_SCENARIO])
    ]);
    const samples = records.length ? (await query(`SELECT af.id AS feedback_id, sample.*
      FROM action_feedback af
      JOIN LATERAL (
        SELECT m.* FROM measurements m
        JOIN nodes n ON n.dev_eui=m.dev_eui
        WHERE n.organization_id=af.organization_id AND n.section_id=af.section_id
          AND n.archived_at IS NULL
          AND m.time>=af.created_at+INTERVAL '10 minutes'
          AND m.time<=af.created_at+INTERVAL '60 minutes'
        ORDER BY m.time DESC LIMIT 500
      ) sample ON TRUE
      WHERE af.organization_id=$1 AND af.id=ANY($2::text[]) AND af.status='completed'
      ORDER BY af.id, sample.time ASC`, [organizationId, records.map(row => row.id)])).rows : [];
    const byRecord = new Map();
    for (const sample of samples) {
      if (!byRecord.has(sample.feedback_id)) byRecord.set(sample.feedback_id, []);
      byRecord.get(sample.feedback_id).push(sample);
    }
    const history = records.map(row => {
      const feedback = publicActionFeedback(row);
      const action = { ...row.action_payload, areaId: row.area_id, areaName: row.area_name };
      return {
        ...feedback, action, createdByName: row.created_by_name || null,
        outcome: row.status === 'completed'
          ? evaluateAreaTemperatureOutcome(action, feedback, temperatureSeriesEvidence(byRecord.get(row.id) || [], action)) : null
      };
    });
    res.json({
      generatedAt: new Date().toISOString(),
      canRecord: ['owner', 'admin', 'grower', 'technician'].includes(req.user.role),
      currentUserId: req.user.id,
      items: mergeAreaTemperatureWorkflow(buildAreaTemperatureActions(snapshots), history)
    });
  } catch (error) {
    console.error('[api] GET /actions/temperature:', error.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: 'Temperature workflow could not be loaded' } });
  }
});

app.post(
  '/actions/today/:actionId/assignment',
  requireAuth,
  requireRole('owner', 'admin', 'grower'),
  async (req, res) => {
    try {
      const organizationId = getOrganizationId(req);
      const actionId = String(req.params.actionId || '').trim();
      const assignedTo = String(req.body?.assignedTo || '').trim();
      const priority = String(req.body?.priority || 'normal').trim();
      const dueAt = req.body?.dueAt ? new Date(req.body.dueAt) : null;
      const action = req.body?.action;

      if (!action || action.id !== actionId || !action.sectionId || !action.metricId) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'A matching action snapshot is required' } });
      }
      if (!['urgent', 'high', 'normal', 'low'].includes(priority)) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Unknown action priority' } });
      }
      if (dueAt && !Number.isFinite(dueAt.getTime())) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid due date' } });
      }
      const section = await getSectionById(action.sectionId, organizationId);
      if (!section || !actionId.startsWith(`${section.id}:${action.metricId}:`)) {
        return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Action section was not found' } });
      }

      if (!assignedTo) {
        const { rows: activeRows } = await query(
          `SELECT status FROM action_feedback
           WHERE organization_id=$1 AND action_id=$2
           ORDER BY created_at DESC LIMIT 1`,
          [organizationId, actionId]
        );
        if (activeRows[0]?.status === 'in_progress') {
          return res.status(409).json({ error: { code: 'ACTION_ALREADY_STARTED', message: 'A started check cannot be unassigned' } });
        }
        await query(
          `DELETE FROM action_assignments WHERE organization_id=$1 AND action_id=$2`,
          [organizationId, actionId]
        );
        return res.json({ assignment: null });
      }

      const { rows: memberRows } = await query(
        `SELECT u.id, u.display_name
         FROM organization_memberships m
         JOIN users u ON u.id=m.user_id AND u.is_active=true
         WHERE m.organization_id=$1 AND m.user_id=$2
           AND m.role IN ('owner', 'admin', 'grower', 'technician')
         LIMIT 1`,
        [organizationId, assignedTo]
      );
      if (!memberRows[0]) {
        return res.status(400).json({ error: { code: 'INVALID_ASSIGNEE', message: 'Choose an active team member who can perform checks' } });
      }

      const { rows: activeRows } = await query(
        `SELECT status FROM action_feedback
         WHERE organization_id=$1 AND action_id=$2
         ORDER BY created_at DESC LIMIT 1`,
        [organizationId, actionId]
      );
      if (activeRows[0]?.status === 'in_progress') {
        return res.status(409).json({ error: { code: 'ACTION_ALREADY_STARTED', message: 'A started check cannot be reassigned' } });
      }

      const { rows } = await query(
        `INSERT INTO action_assignments (
           id, organization_id, action_id, section_id, assigned_to, assigned_by,
           priority, due_at, action_payload, active
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,true)
         ON CONFLICT (organization_id, action_id) DO UPDATE SET
           section_id=EXCLUDED.section_id,
           assigned_to=EXCLUDED.assigned_to,
           assigned_by=EXCLUDED.assigned_by,
           priority=EXCLUDED.priority,
           due_at=EXCLUDED.due_at,
           action_payload=EXCLUDED.action_payload,
           active=true,
           updated_at=now()
         RETURNING id, assigned_to, assigned_by, priority, due_at, updated_at`,
        [
          randomUUID(), organizationId, actionId, section.id, assignedTo, req.user.id,
          priority, dueAt ? dueAt.toISOString() : null, JSON.stringify(action)
        ]
      );
      res.json({
        assignment: publicActionAssignment({
          ...rows[0],
          assigned_to_name: memberRows[0].display_name,
          assigned_by_name: req.user.name
        })
      });
    } catch (e) {
      console.error('[api] POST /actions/today/:actionId/assignment:', e.message);
      res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
    }
  }
);

app.post(
  '/actions/today/:actionId/feedback',
  requireAuth,
  requireRole('owner', 'admin', 'grower', 'technician'),
  async (req, res) => {
    let client;
    try {
      const organizationId = getOrganizationId(req);
      const actionId = String(req.params.actionId || '').trim();
      const status = String(req.body?.status || '').trim();
      const note = String(req.body?.note || '').trim();
      let action = req.body?.action;
      const requestedExecutionDetails = req.body?.executionDetails;

      if (!['in_progress', 'completed', 'deferred', 'failed'].includes(status)) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Unknown action feedback status' } });
      }
      if (!action || action.id !== actionId || !action.sectionId || !action.metricId) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'A matching action snapshot is required' } });
      }
      if (actionId.length > 240 || note.length > 500) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Action feedback is too long' } });
      }

      const allowedExecutionTypes = new Set([
        'ventilation_increased', 'ventilation_reduced', 'vents_opened',
        'heating_increased', 'heating_reduced', 'cooling_increased', 'cooling_reduced',
        'humidification_increased', 'humidification_reduced', 'irrigation_adjusted',
        'shading_adjusted', 'equipment_checked', 'other'
      ]);
      let executionDetails = null;
      if (status === 'completed') {
        if (!requestedExecutionDetails || typeof requestedExecutionDetails !== 'object' || Array.isArray(requestedExecutionDetails)) {
          return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Record what was actually performed before requesting verification' } });
        }
        const type = String(requestedExecutionDetails?.type || '').trim();
        const adjustment = String(requestedExecutionDetails?.adjustment || '').trim();
        const durationValue = requestedExecutionDetails?.durationMinutes;
        const durationMinutes = durationValue === '' || durationValue === null || durationValue === undefined
          ? null
          : Number(durationValue);
        if (!allowedExecutionTypes.has(type)) {
          return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Select the action that was actually performed' } });
        }
        if (!adjustment || adjustment.length > 160) {
          return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Describe the performed action in 160 characters or less' } });
        }
        if (durationMinutes !== null && (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440)) {
          return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Action duration must be between 1 and 1440 minutes' } });
        }
        executionDetails = { type, adjustment, durationMinutes };
      } else if (status !== 'completed' && requestedExecutionDetails !== undefined && requestedExecutionDetails !== null) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Execution details are only accepted for completed actions' } });
      }

      const section = await getSectionById(action.sectionId, organizationId);
      if (!section) {
        return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Section not found' } });
      }
      const expectedPrefix = `${section.id}:${action.metricId}:`;
      if (!actionId.startsWith(expectedPrefix)) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Action identity does not match its section' } });
      }

      if (action.scenario === AREA_TEMPERATURE_SCENARIO && status === 'in_progress') {
        const { snapshots } = await loadCurrentRiskSnapshots(organizationId, action.sectionId, undefined, true);
        const canonical = buildAreaTemperatureActions(snapshots).find(item => item.id === actionId);
        if (!canonical) return res.status(409).json({ error: { code: 'TEMPERATURE_CHANGED', message: 'There is no confirmed high temperature condition now. Refresh before starting.' } });
        // Keep the client's observation identity only if it is still the exact
        // server reading, so completion can locate the persisted start record.
        if (canonical.observedAt !== action.observedAt) return res.status(409).json({ error: { code: 'TEMPERATURE_CHANGED', message: 'New temperature readings are available. Refresh before starting.' } });
        action = canonical;
      }
      const observedAt = String(action.observedAt || 'unknown');
      client = await pool.connect();
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
        [organizationId, action.scenario === AREA_TEMPERATURE_SCENARIO ? actionId : `${actionId}|${observedAt}`]
      );
      if (action.scenario === AREA_TEMPERATURE_SCENARIO && status === 'in_progress') {
        const { rows: activeRows } = await client.query(
          `SELECT status, action_payload FROM action_feedback
           WHERE organization_id=$1 AND action_id=$2 AND action_payload->>'scenario'=$3
           ORDER BY created_at DESC LIMIT 1`, [organizationId, actionId, AREA_TEMPERATURE_SCENARIO]);
        if (activeRows[0]?.status === 'in_progress' && activeRows[0].action_payload?.observedAt !== observedAt) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: { code: 'ACTION_ALREADY_STARTED', message: 'This Area temperature check is already in progress. Refresh to continue.' } });
        }
      }
      const { rows: existingRows } = await client.query(
        `SELECT id, action_id, status, note, execution_details, created_by, created_at
         FROM action_feedback
         WHERE organization_id=$1 AND action_id=$2 AND status=$3 AND created_by=$4
           AND COALESCE(action_payload->>'observedAt', 'unknown')=$5
         ORDER BY created_at DESC
         LIMIT 1`,
        [organizationId, actionId, status, req.user.id, observedAt]
      );
      if (existingRows[0]) {
        await client.query('COMMIT');
        return res.json({ feedback: publicActionFeedback(existingRows[0]), deduplicated: true });
      }
      const { rows: latestRows } = await client.query(
        `SELECT status, created_by, created_at, action_payload
         FROM action_feedback
         WHERE organization_id=$1 AND action_id=$2
           AND COALESCE(action_payload->>'observedAt', 'unknown')=$3
         ORDER BY created_at DESC
         LIMIT 1`,
        [organizationId, actionId, observedAt]
      );
      const latestFeedback = latestRows[0] || null;
      if (action.scenario === AREA_TEMPERATURE_SCENARIO && status !== 'in_progress'
          && latestFeedback?.action_payload?.scenario !== AREA_TEMPERATURE_SCENARIO) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: { code: 'INVALID_ACTION_TRANSITION', message: 'Start this confirmed Area temperature check before recording work' } });
      }
      if (latestFeedback?.action_payload?.scenario === AREA_TEMPERATURE_SCENARIO) action = latestFeedback.action_payload;
      if (status === 'in_progress') {
        const { rows: assignmentRows } = await client.query(
          `SELECT assigned_to FROM action_assignments
           WHERE organization_id=$1 AND action_id=$2 AND active=true
           LIMIT 1`,
          [organizationId, actionId]
        );
        if (assignmentRows[0] && assignmentRows[0].assigned_to !== req.user.id) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            error: { code: 'ACTION_ASSIGNED_TO_ANOTHER_USER', message: 'This check is assigned to another employee' }
          });
        }
      }
      if (!isActionFeedbackTransitionAllowed(latestFeedback?.status || null, status)) {
        await client.query('ROLLBACK');
        const message = status === 'completed'
          ? 'Start the check before recording performed work'
          : status === 'failed'
            ? 'Start the check before recording that it could not be completed'
            : latestFeedback?.status === 'in_progress'
              ? 'This check is already in progress'
              : 'This sensor observation has already been submitted for verification';
        return res.status(409).json({
          error: {
            code: 'INVALID_ACTION_TRANSITION',
            message
          }
        });
      }
      if (
        (status === 'completed' || status === 'failed')
        && latestFeedback?.created_by
        && latestFeedback.created_by !== req.user.id
      ) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: { code: 'ACTION_STARTED_BY_ANOTHER_USER', message: 'Only the employee who started this check can record its result' }
        });
      }

      const { rows } = await client.query(
        `INSERT INTO action_feedback (
           id, organization_id, action_id, section_id, metric_id,
           status, note, execution_details, action_payload, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10)
         RETURNING id, action_id, status, note, execution_details, created_by, created_at`,
        [
          randomUUID(), organizationId, actionId, section.id, action.metricId,
          status, note, executionDetails ? JSON.stringify(executionDetails) : null, JSON.stringify(action), req.user.id
        ]
      );
      if (status === 'completed' || status === 'failed') {
        await client.query(
          `UPDATE action_assignments SET active=false, updated_at=now()
           WHERE organization_id=$1 AND action_id=$2`,
          [organizationId, actionId]
        );
      }
      await client.query('COMMIT');

      res.status(201).json({ feedback: publicActionFeedback(rows[0]), deduplicated: false });
    } catch (e) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      console.error('[api] POST /actions/today/:actionId/feedback:', e.message);
      res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
    } finally {
      client?.release();
    }
  }
);

app.get('/actions/history', requireAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const organizationId = getOrganizationId(req);
    const limit = Math.max(1, Math.min(Math.floor(Number(req.query.limit) || 20), 100));
    const { rows: feedbackRows } = await query(
      `WITH latest_feedback AS (
         SELECT DISTINCT ON (action_id, COALESCE(action_payload->>'observedAt', 'unknown')) *
         FROM action_feedback
         WHERE organization_id=$1
         ORDER BY action_id, COALESCE(action_payload->>'observedAt', 'unknown'), created_at DESC
       )
       SELECT af.id, af.action_id, af.section_id, af.metric_id, af.status, af.note, af.execution_details,
              af.action_payload, af.created_by, af.created_at,
              s.name AS section_name, a.name AS area_name, u.display_name AS created_by_name
       FROM latest_feedback af
       JOIN sections s ON s.id=af.section_id AND s.organization_id=af.organization_id
       LEFT JOIN areas a ON a.id=s.area_id AND a.organization_id=af.organization_id
       LEFT JOIN users u ON u.id=af.created_by
       ORDER BY af.created_at DESC
       LIMIT $2`,
      [organizationId, limit]
    );

    const feedbackIds = feedbackRows.map((row) => row.id);
    const measurementsByFeedback = new Map();
    if (feedbackIds.length > 0) {
      const { rows } = await query(
        `SELECT af.id AS feedback_id, sample.*
         FROM action_feedback af
         JOIN LATERAL (
           SELECT m.*
           FROM measurements m
           JOIN nodes n ON n.dev_eui=m.dev_eui
           WHERE n.organization_id=af.organization_id
             AND n.section_id=af.section_id
             AND (af.action_payload->>'scenario' IS DISTINCT FROM 'area-temperature-v1' OR n.archived_at IS NULL)
             AND m.time>af.created_at
             AND m.time<=af.created_at + INTERVAL '4 hours'
           ORDER BY CASE WHEN af.action_payload->>'scenario'='area-temperature-v1' THEN m.time END DESC,
                    m.time ASC
           LIMIT 500
         ) sample ON TRUE
         WHERE af.organization_id=$1 AND af.id=ANY($2::text[])
         ORDER BY af.id, sample.time ASC`,
        [organizationId, feedbackIds]
      );
      for (const measurement of rows) {
        if (!measurementsByFeedback.has(measurement.feedback_id)) measurementsByFeedback.set(measurement.feedback_id, []);
        measurementsByFeedback.get(measurement.feedback_id).push(measurement);
      }
    }

    res.json({
      items: feedbackRows.map((row) => {
        const feedback = publicActionFeedback(row);
        const action = row.action_payload || {};
        const evidence = action.scenario === AREA_TEMPERATURE_SCENARIO
          ? temperatureSeriesEvidence(measurementsByFeedback.get(row.id) || [], action)
          : action.verificationMode === 'uniformity'
          ? uniformitySeriesSnapshot(measurementsByFeedback.get(row.id) || [], row.metric_id)
          : metricSeriesSnapshot(measurementsByFeedback.get(row.id) || [], row.metric_id);
        return {
          ...feedback,
          sectionId: row.section_id,
          sectionName: row.section_name,
          areaName: row.area_name || '',
          metricId: row.metric_id,
          metricLabel: action.metricLabel || row.metric_id,
          title: action.title || 'Recommended action',
          unit: action.unit || METRIC_UNITS[row.metric_id] || '',
          action,
          createdByName: row.created_by_name || null,
          outcome: evaluateActionOutcome(action, feedback, evidence)
        };
      })
    });
  } catch (e) {
    console.error('[api] GET /actions/history:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.delete('/actions/reset', requireAuth, requireRole('owner', 'admin'), async (req, res) => {
  let client;
  try {
    if (String(req.body?.confirm || '') !== 'RESET') {
      return res.status(400).json({
        error: { code: 'CONFIRMATION_REQUIRED', message: 'Type RESET to confirm the action reset' }
      });
    }
    const organizationId = getOrganizationId(req);
    client = await pool.connect();
    await client.query('BEGIN');
    const feedbackResult = await client.query(
      `DELETE FROM action_feedback
       WHERE organization_id=$1`,
      [organizationId]
    );
    const assignmentResult = await client.query(
      `DELETE FROM action_assignments
       WHERE organization_id=$1`,
      [organizationId]
    );
    await client.query('COMMIT');
    res.json({
      reset: true,
      deletedCount: (feedbackResult.rowCount || 0) + (assignmentResult.rowCount || 0)
    });
  } catch (e) {
    await client?.query('ROLLBACK').catch(() => {});
    console.error('[api] DELETE /actions/reset:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  } finally {
    client?.release();
  }
});

app.get('/actions/overview-summary', requireAuth, async (req, res) => {
  try {
    const organizationId = getOrganizationId(req);
    const requestedAreaId = String(req.query.areaId || '').trim();
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const { rows: feedbackRows } = await query(
      `WITH latest_feedback AS (
         SELECT DISTINCT ON (action_id, COALESCE(action_payload->>'observedAt', 'unknown')) *
         FROM action_feedback
         WHERE organization_id=$1 AND created_at >= $2
         ORDER BY action_id, COALESCE(action_payload->>'observedAt', 'unknown'), created_at DESC
       )
       SELECT af.id, af.action_id, af.section_id, af.metric_id, af.status, af.note, af.execution_details,
              af.action_payload, af.created_by, af.created_at,
              s.name AS section_name, a.name AS area_name, u.display_name AS created_by_name
       FROM latest_feedback af
       JOIN sections s ON s.id=af.section_id AND s.organization_id=af.organization_id
       LEFT JOIN areas a ON a.id=s.area_id AND a.organization_id=af.organization_id
       LEFT JOIN users u ON u.id=af.created_by
       WHERE ($3::text='' OR s.area_id=$3)
       ORDER BY af.created_at DESC`,
      [organizationId, monthStart, requestedAreaId]
    );

    const feedbackIds = feedbackRows.map((row) => row.id);
    const measurementsByFeedback = new Map();
    if (feedbackIds.length > 0) {
      const { rows } = await query(
        `SELECT af.id AS feedback_id, sample.*
         FROM action_feedback af
         JOIN LATERAL (
           SELECT m.*
           FROM measurements m
           JOIN nodes n ON n.dev_eui=m.dev_eui
           WHERE n.organization_id=af.organization_id
             AND n.section_id=af.section_id
             AND (af.action_payload->>'scenario' IS DISTINCT FROM 'area-temperature-v1' OR n.archived_at IS NULL)
             AND m.time>af.created_at
             AND m.time<=af.created_at + INTERVAL '4 hours'
           ORDER BY CASE WHEN af.action_payload->>'scenario'='area-temperature-v1' THEN m.time END DESC,
                    m.time ASC
           LIMIT 500
         ) sample ON TRUE
         WHERE af.organization_id=$1 AND af.id=ANY($2::text[])
         ORDER BY af.id, sample.time ASC`,
        [organizationId, feedbackIds]
      );
      for (const measurement of rows) {
        if (!measurementsByFeedback.has(measurement.feedback_id)) measurementsByFeedback.set(measurement.feedback_id, []);
        measurementsByFeedback.get(measurement.feedback_id).push(measurement);
      }
    }

    const items = feedbackRows.map((row) => {
      const feedback = publicActionFeedback(row);
      const action = row.action_payload || {};
      const evidence = action.scenario === AREA_TEMPERATURE_SCENARIO
          ? temperatureSeriesEvidence(measurementsByFeedback.get(row.id) || [], action)
          : action.verificationMode === 'uniformity'
        ? uniformitySeriesSnapshot(measurementsByFeedback.get(row.id) || [], row.metric_id)
        : metricSeriesSnapshot(measurementsByFeedback.get(row.id) || [], row.metric_id);
      return {
        ...feedback,
        sectionId: row.section_id,
        sectionName: row.section_name,
        areaName: row.area_name || '',
        metricId: row.metric_id,
        metricLabel: action.metricLabel || row.metric_id,
        title: action.title || 'Recommended action',
        unit: action.unit || METRIC_UNITS[row.metric_id] || '',
        createdByName: row.created_by_name || null,
        outcome: evaluateActionOutcome(action, feedback, evidence)
      };
    });

    const summarize = (from) => {
      const scoped = items.filter((item) => new Date(item.createdAt) >= from);
      const completed = scoped.filter((item) => item.status === 'completed');
      const responseMinutes = completed
        .map((item) => {
          const baseline = new Date(item.outcome?.baselineObservedAt || 0).getTime();
          const recorded = new Date(item.createdAt || 0).getTime();
          return Number.isFinite(baseline) && baseline > 0 && recorded >= baseline
            ? (recorded - baseline) / 60_000
            : null;
        })
        .filter((value) => value !== null)
        .sort((left, right) => left - right);
      return {
        checksRecorded: scoped.length,
        inProgress: scoped.filter((item) => item.status === 'in_progress').length,
        completed: completed.length,
        conditionsRestored: completed.filter((item) => item.outcome?.state === 'target_reached').length,
        improvementsConfirmed: completed.filter((item) => ['target_reached', 'improving'].includes(item.outcome?.state)).length,
        awaitingVerification: completed.filter((item) => item.outcome?.state === 'awaiting_data').length,
        unchanged: completed.filter((item) => item.outcome?.state === 'unchanged').length,
        worsened: completed.filter((item) => item.outcome?.state === 'worsened').length,
        medianResponseMinutes: responseMinutes.length
          ? Math.round(responseMinutes.length % 2
              ? responseMinutes[Math.floor(responseMinutes.length / 2)]
              : (responseMinutes[responseMinutes.length / 2 - 1] + responseMinutes[responseMinutes.length / 2]) / 2)
          : null
      };
    };

    res.json({
      generatedAt: now.toISOString(),
      today: summarize(todayStart),
      month: summarize(monthStart),
      recentResults: items.filter((item) => item.status === 'completed').slice(0, 5)
    });
  } catch (e) {
    console.error('[api] GET /actions/overview-summary:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.get('/readings/latest', requireAuth, async (req, res) => {
  const timing = createServerTiming();
  timing.add('auth', req.authDurationMs, 'session');
  try {
    const organizationId = getOrganizationId(req);
    const requestedSectionId = String(req.query.sectionId || '');
    const payload = await buildLatestReadings(requestedSectionId, organizationId, timing);
    timing.apply(res);
    res.json(payload);
  } catch (e) {
    if (Number(e?.status) >= 400 && Number(e?.status) < 500) {
      return res.status(Number(e.status)).json({
        error: { code: e.code || 'READINGS_ERROR', message: e.message }
      });
    }
    console.error('[api] /readings/latest:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

function latestReadingsError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}


async function buildLatestReadings(requestedSectionId, organizationId, timing = null) {
    const [section, nodeResult] = await Promise.all([
      getSectionById(requestedSectionId, organizationId),
      query(
        `SELECT dev_eui, name, last_profile
         FROM nodes
         WHERE organization_id=$1 AND section_id=$2 AND archived_at IS NULL
         ORDER BY created_at ASC`,
        [organizationId, requestedSectionId]
      )
    ]);
    if (!section) throw latestReadingsError(404, 'NOT_FOUND', 'Unknown sectionId');
    const nodeRows = nodeResult.rows;
    if (!nodeRows.length) {
      throw latestReadingsError(404, 'NO_NODES', 'No nodes registered in this section');
    }
    timing?.mark('setup', 'section and nodes');

    const devEuis = nodeRows.map((node) => normalizeDevEui(node.dev_eui));
    const [readingContextResult, recentRows] = await Promise.all([
      query(
        `SELECT node_dev_eui, port, medium, target_type, target_name, spatial_scope,
                depth_cm, height_cm, use_for_section_score, allow_spatial_interpolation
         FROM node_sensor_configs
         WHERE organization_id=$1 AND node_dev_eui=ANY($2::text[])`,
        [organizationId, devEuis]
      ),
      // A separate bounded lookup gives PostgreSQL each concrete DevEUI. This
      // reliably selects the composite latest-by-Node index; the former
      // parameterized LATERAL query could scan most of the global time index
      // once per Node as the measurements table grew.
      loadRecentMeasurementsByNode(devEuis)
    ]);
    const readingContextRows = readingContextResult.rows;
    const readingContexts = sensorConfigsByNode(readingContextRows);
    timing?.mark('source', 'contexts and recent readings');
    const recentByDevEui = new Map();
    recentRows.forEach((row) => {
      const devEui = normalizeDevEui(row.dev_eui);
      if (!recentByDevEui.has(devEui)) recentByDevEui.set(devEui, []);
      recentByDevEui.get(devEui).push(row);
    });
    const latestRows = [...recentByDevEui.values()].flatMap((rows) => rows.slice(0, 1));
    const latestByDevEui = new Map(latestRows.map((row) => [normalizeDevEui(row.dev_eui), row]));
    const samples = nodeRows.map((node) => ({
      node,
      measurement: latestByDevEui.get(normalizeDevEui(node.dev_eui)) || null
    }));
    const reportingSamples = samples.filter((sample) => sample.measurement);
    if (!reportingSamples.length) {
      throw latestReadingsError(404, 'NO_DATA', 'No readings');
    }

    const expectedIntervalForSample = (sample) => {
      const reported = Number(sample.measurement?.raw_object?.expected_uplink_interval_s);
      return Number.isFinite(reported) && reported >= 30
        ? reported
        : Math.max(600, expectedUplinkIntervalSec(sample.node.last_profile));
    };
    const currentSamples = reportingSamples.filter((sample) => {
      const status = statusFromMeasurementTime(
        sample.measurement.time,
        Date.now(),
        expectedIntervalForSample(sample)
      );
      return status === 'live' || status === 'delayed';
    });

    const currentDevEuis = currentSamples.map((sample) => normalizeDevEui(sample.node.dev_eui));
    const currentMeasurementTimes = currentSamples.map((sample) => sample.measurement.time);
    const { rows: oneHourBaselineRows } = currentDevEuis.length
      ? await query(
        `SELECT baseline.*
         FROM unnest($1::text[], $2::timestamptz[]) latest(dev_eui, time)
         JOIN LATERAL (
           SELECT measurement.*
           FROM measurements measurement
           WHERE measurement.dev_eui=latest.dev_eui
             AND measurement.time BETWEEN latest.time - INTERVAL '80 minutes'
                                      AND latest.time - INTERVAL '40 minutes'
           ORDER BY ABS(EXTRACT(EPOCH FROM (measurement.time - (latest.time - INTERVAL '1 hour'))))
           LIMIT 1
         ) baseline ON TRUE`,
        [currentDevEuis, currentMeasurementTimes]
      )
      : { rows: [] };
    timing?.mark('baseline', 'one hour baseline');
    const oneHourBaselineByDevEui = new Map(
      oneHourBaselineRows.map((row) => [normalizeDevEui(row.dev_eui), row])
    );
    const oneHourBaselineSamples = currentSamples
      .map((sample) => ({
        node: sample.node,
        measurement: oneHourBaselineByDevEui.get(normalizeDevEui(sample.node.dev_eui)) || null
      }))
      .filter((sample) => sample.measurement);

    const collectSourcesByMetric = (metricSamples) => {
      const collected = {};
      const addSource = (metric, sample, value) => {
        const numericValue = normalizeTelemetryNumber(value);
        if (numericValue === null) return;
        if (!collected[metric]) collected[metric] = [];
        collected[metric].push({
          value: numericValue,
          observedAt: sample.measurement.time,
          expectedIntervalSec: sensorMeasurementIntervalSec(metric, sample.measurement.profile || sample.node.last_profile, expectedIntervalForSample(sample)),
          devEui: normalizeDevEui(sample.node.dev_eui),
          nodeName: sample.node.name || sample.node.dev_eui,
          measurementContext: publicMeasurementContextForMetric(
            readingContexts.get(normalizeDevEui(sample.node.dev_eui)), metric
          )
        });
      };

      metricSamples.forEach((sample) => {
        for (const [column, metric] of Object.entries(METRIC_MAP)) {
          if (measurementReportsMetric(sample.measurement, metric)) {
            addSource(metric, sample, sample.measurement[column]);
          }
        }
        if (measurementReportsMetric(sample.measurement, 'airTemp') && measurementReportsMetric(sample.measurement, 'humidity')) {
          addSource('vpd', sample, calcVPD(sample.measurement.temperature, sample.measurement.humidity));
        }
      });
      return collected;
    };

    const collectLatestKnownSourcesByMetric = () => {
      const metricSamples = [];
      nodeRows.forEach((node) => {
        const measurements = recentByDevEui.get(normalizeDevEui(node.dev_eui)) || [];
        for (const [column, metric] of Object.entries(METRIC_MAP)) {
          const measurement = measurements.find((candidate) =>
            measurementReportsMetric(candidate, metric)
            && normalizeTelemetryNumber(candidate[column]) !== null
          );
          if (measurement) metricSamples.push({ node, measurement, metric, value: measurement[column] });
        }
        const vpdMeasurement = measurements.find((candidate) =>
          measurementReportsMetric(candidate, 'airTemp')
          && measurementReportsMetric(candidate, 'humidity')
          && normalizeTelemetryNumber(calcVPD(candidate.temperature, candidate.humidity)) !== null
        );
        if (vpdMeasurement) {
          metricSamples.push({
            node,
            measurement: vpdMeasurement,
            metric: 'vpd',
            value: calcVPD(vpdMeasurement.temperature, vpdMeasurement.humidity)
          });
        }
      });

      const collected = {};
      metricSamples.forEach((sample) => {
        if (!collected[sample.metric]) collected[sample.metric] = [];
        collected[sample.metric].push({
          value: normalizeTelemetryNumber(sample.value),
          observedAt: sample.measurement.time,
          expectedIntervalSec: sensorMeasurementIntervalSec(sample.metric, sample.measurement.profile || sample.node.last_profile, expectedIntervalForSample(sample)),
          devEui: normalizeDevEui(sample.node.dev_eui),
          nodeName: sample.node.name || sample.node.dev_eui,
          measurementContext: publicMeasurementContextForMetric(
            readingContexts.get(normalizeDevEui(sample.node.dev_eui)), sample.metric
          )
        });
      });
      return collected;
    };

    // Keep last-known values visible after an uplink interruption. Their own
    // timestamps let the client mark them delayed or offline instead of "No data".
    const sourcesByMetric = collectLatestKnownSourcesByMetric();
    const oneHourBaselineSourcesByMetric = collectSourcesByMetric(oneHourBaselineSamples);

    const observations = Object.fromEntries(
      Object.entries(sourcesByMetric).map(([metric, sources]) => {
        const semanticallyIncludedSources = sources.filter((source) =>
          includesMeasurementInSection(metric, source.measurementContext)
        );
        // Keep each Node's last-known value in `nodes`, but do not let an
        // offline/stale device distort what is presented as the current
        // Section average. Delayed uplinks remain usable within the same
        // freshness policy used for reportingNodes.
        const sectionSources = semanticallyIncludedSources.filter((source) => {
          const status = statusFromMeasurementTime(
            source.observedAt,
            Date.now(),
            source.expectedIntervalSec
          );
          return status === 'live' || status === 'delayed';
        });
        const values = sectionSources.map((source) => source.value);
        const value = meanValue(values);
        const oneHourBaselineSources = oneHourBaselineSourcesByMetric[metric] || [];
        const oneHourBaselineByNode = new Map(
          oneHourBaselineSources.map((source) => [source.devEui, source.value])
        );
        const oneHourChange = meanValue(sectionSources.flatMap((source) => {
          const baseline = oneHourBaselineByNode.get(source.devEui);
          return Number.isFinite(baseline) ? [source.value - baseline] : [];
        }));
        const freshnessPool = sectionSources.length ? sectionSources : sources;
        const leastFreshSource = [...freshnessPool].sort((a, b) => {
          const aAgeRatio = (Date.now() - new Date(a.observedAt).getTime()) / (a.expectedIntervalSec * 1000);
          const bAgeRatio = (Date.now() - new Date(b.observedAt).getTime()) / (b.expectedIntervalSec * 1000);
          return bAgeRatio - aAgeRatio;
        })[0];
        return [metric, {
          value,
          change1h: oneHourChange === null ? null : Number(oneHourChange.toFixed(6)),
          lastObservedAt: leastFreshSource.observedAt,
          expectedIntervalSec: leastFreshSource.expectedIntervalSec,
          unit: METRIC_UNITS[metric] || '',
          aggregation: 'section_mean',
          reportingSensors: sectionSources.length,
          pointSensors: sources.filter((source) => source.measurementContext.spatialScope === 'point').length,
          range: values.length ? { min: Math.min(...values), max: Math.max(...values) } : null,
          nodes: sources
        }];
      })
    );

    const latestReceivedAt = reportingSamples
      .map((sample) => sample.measurement.time)
      .sort((a, b) => new Date(b) - new Date(a))[0];
    const intervalSamples = currentSamples.length ? currentSamples : reportingSamples;
    const sectionExpectedUplinkIntervalSec = Math.max(
      ...intervalSamples.map(expectedIntervalForSample)
    );
    const airTemp = observations.airTemp?.value;
    const humidity = observations.humidity?.value;
    timing?.mark('compute', 'readings model');

    return {
      sectionId: section.id,
      lastReceivedAt: latestReceivedAt,
      expectedUplinkIntervalSec: sectionExpectedUplinkIntervalSec,
      reportingNodes: currentSamples.length,
      registeredNodes: nodeRows.length,
      observations,
      derived: {
        dew_point: Number.isFinite(airTemp) && Number.isFinite(humidity) ? calcDewPoint(airTemp, humidity) : null,
        absolute_humidity: Number.isFinite(airTemp) && Number.isFinite(humidity) ? calcAbsoluteHumidity(airTemp, humidity) : null
      }
    };
}

async function mapLatestReadings(sectionIds, organizationId, concurrency = 2) {
  const results = new Array(sectionIds.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, sectionIds.length) }, async () => {
    while (cursor < sectionIds.length) {
      const index = cursor;
      cursor += 1;
      const sectionId = sectionIds[index];
      try {
        results[index] = { sectionId, value: await buildLatestReadings(sectionId, organizationId) };
      } catch (error) {
        results[index] = {
          sectionId,
          error: {
            status: Number(error?.status) || 500,
            code: error?.code || 'DB_ERROR',
            message: Number(error?.status) >= 400 && Number(error?.status) < 500
              ? error.message
              : 'Latest readings could not be loaded'
          }
        };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

app.get('/readings/latest-batch', requireAuth, async (req, res) => {
  const timing = createServerTiming();
  timing.add('auth', req.authDurationMs, 'session');
  const sectionIds = [...new Set(String(req.query.sectionIds || '')
    .split(',')
    .map((sectionId) => sectionId.trim())
    .filter(Boolean))];
  if (!sectionIds.length || sectionIds.length > 50) {
    return res.status(400).json({
      error: { code: 'VALIDATION_ERROR', message: 'Provide between 1 and 50 sectionIds' }
    });
  }
  try {
    const organizationId = getOrganizationId(req);
    const results = await mapLatestReadings(sectionIds, organizationId);
    const readings = {};
    const errors = {};
    results.forEach((result) => {
      if (result.value) readings[result.sectionId] = result.value;
      else errors[result.sectionId] = result.error;
    });
    timing.mark('sections', `${sectionIds.length} sections`);
    timing.apply(res);
    res.json({ readings, errors });
  } catch (e) {
    console.error('[api] /readings/latest-batch:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

function historicalSensorPresenceCondition(sensorPath) {
  const value = `raw_object->'sensors'->'${sensorPath}'->>'present'`;
  return `(${value} IS NULL OR lower(${value}) IN ('true', '1'))`;
}

function historyPresenceCondition(metric) {
  const sensorPath = METRIC_SENSOR_KEYS[metric];
  return sensorPath
    ? historicalSensorPresenceCondition(sensorPath)
    : 'TRUE';
}

async function getSectionHistoryScope(sectionId, organizationId, { includeArchived = true } = {}) {

  const [legacyDevEuis, { rows: historical }] = await Promise.all([
    getSectionDevEuis(sectionId, organizationId, { includeArchived }),
    query(
      `SELECT dc.id, dc.node_id
       FROM diagnostic_contexts dc
       LEFT JOIN nodes n ON n.organization_id=dc.organization_id AND n.dev_eui=dc.node_id
       WHERE dc.organization_id=$1 AND dc.section_id=$2
         AND ($3::boolean OR n.archived_at IS NULL)`,
      [organizationId, sectionId, includeArchived]
    )
  ]);
  const allDevEuis = [...new Set([...legacyDevEuis, ...historical.map(row => row.node_id)])];
  const scope = { organizationId, sectionId, legacyDevEuis, contextIds: historical.map(row => row.id) };
  if (!allDevEuis.length) return { ...scope, allDevEuis, contexts: new Map() };
  const { rows } = await query(
    `SELECT node_dev_eui, port, medium, target_type, target_name, spatial_scope,
            depth_cm, height_cm, use_for_section_score, allow_spatial_interpolation
     FROM node_sensor_configs
     WHERE organization_id=$1 AND node_dev_eui=ANY($2::text[])`,
    [organizationId, allDevEuis]
  );
  return { ...scope, allDevEuis, contexts: sensorConfigsByNode(rows) };
}

// Captured context identifies the original section. Only legacy readings lack it.
const HISTORY_SECTION_FILTER = `(diagnostic_context_id = ANY($4::text[])
  OR (diagnostic_context_id IS NULL AND dev_eui = ANY($5::text[])))`;

function historyQueryParams(devEuis, from, to, scope) {
  return [devEuis, from, to, scope.contextIds, scope.legacyDevEuis];
}

function includesMeasurementInSection(metric, context) {
  if (metric === 'batteryLevel') return true;
  if (context.spatialScope === 'point' && context.targetType === 'incubator') return false;
  return !['airTemp', 'humidity', 'vpd'].includes(metric)
    || context.spatialScope === 'representative'
    || context.useForSectionScore === true;
}

function aggregateHistoryDevEuis(scope, metric) {
  return scope.allDevEuis.filter((devEui) => includesMeasurementInSection(
    metric, publicMeasurementContextForMetric(scope.contexts.get(devEui), metric)
  ));
}

const VPD_SQL_EXPRESSION = `ROUND((
  0.6108::double precision
  * exp((17.27 * temperature::double precision) / (temperature::double precision + 237.3))
  * (1.0 - humidity::double precision / 100.0)
)::numeric, 3)`;

function validVpdSqlCondition() {
  return `temperature BETWEEN -80 AND 80 AND humidity BETWEEN 0 AND 100`;
}

app.get('/history/node-metrics', requireAuth, async (req, res) => {
  try {
    const organizationId = getOrganizationId(req);
    const section = await getSectionById(req.query.sectionId, organizationId);
    if (!section) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown sectionId' } });

    const devEuis = [...new Set(String(req.query.devEuis || '').split(',').map(normalizeDevEui))];
    const from = new Date(String(req.query.from || ''));
    const to = new Date(String(req.query.to || ''));
    const duration = to.getTime() - from.getTime();
    if (devEuis.length > 5 || devEuis.some(id => !/^[0-9a-f]{16}$/.test(id))
      || !(duration > 0 && duration <= 31 * 86400000)) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Select up to five Nodes and a range of up to 31 days' } });
    }

    const scope = await getSectionHistoryScope(section.id, organizationId);
    if (devEuis.some(id => !scope.allDevEuis.includes(id))) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Node is not assigned to this section' } });
    }
    const conditions = [
      ...Object.entries(METRIC_TO_COLUMN).map(([metric, column]) =>
        [metric, `${column} IS NOT NULL AND ${historyPresenceCondition(metric)}`]),
      ['vpd', `${validVpdSqlCondition()} AND ${historicalSensorPresenceCondition('sht45')}`]
    ];
    const { rows: [availability] } = await query(
      `SELECT ${conditions.map(([metric, condition]) => `bool_or(${condition}) AS "${metric}"`).join(', ')}
       FROM measurements
       WHERE dev_eui = ANY($1) AND time BETWEEN $2 AND $3 AND ${HISTORY_SECTION_FILTER}`,
      historyQueryParams(devEuis, from, to, scope)
    );
    res.json({ metrics: conditions.map(([metric]) => metric).filter(metric => availability?.[metric] === true) });
  } catch (e) {
    console.error('[api] /history/node-metrics:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

async function addMeasuredMaximum(points, devEuis, metric, from, to, stepMinutes, historyScope) {
  if (!points.length) return points;
  const isVpd = metric === 'vpd';
  const value = isVpd ? `CASE WHEN ${validVpdSqlCondition()} THEN ${VPD_SQL_EXPRESSION} END` : METRIC_TO_COLUMN[metric];
  if (!isVpd && !Object.hasOwn(METRIC_TO_COLUMN, metric)) return points;
  const presence = isVpd ? historicalSensorPresenceCondition('sht45') : historyPresenceCondition(metric);
  // Match the partial peak indexes. The first eligible observation of each
  // device is enough to find the section-wide peak, including its exact time.
  const indexed = metric === 'airTemp' || metric === 'soilEc';
  const sql = indexed
    ? `SELECT peak.time, peak.value FROM unnest($1::text[]) AS device(id)
       CROSS JOIN LATERAL (
         SELECT time, ${value} AS value FROM measurements
         WHERE dev_eui=device.id AND time BETWEEN $2 AND $3 AND ${HISTORY_SECTION_FILTER}
           AND ${presence} AND ${value} IS NOT NULL
         ORDER BY ${value} DESC, time ASC LIMIT 1
       ) peak
       ORDER BY peak.value DESC, peak.time ASC, device.id ASC LIMIT 1`
    : `SELECT time, ${value} AS value FROM measurements
       WHERE dev_eui = ANY($1::text[]) AND time BETWEEN $2 AND $3 AND ${HISTORY_SECTION_FILTER}
         AND ${presence} AND (${value}) IS NOT NULL
       ORDER BY value DESC, time ASC, dev_eui ASC LIMIT 1`;
  const { rows: [peak] } = await query(
    sql,
    historyQueryParams(devEuis, from, to, historyScope)
  );
  if (!peak || !Number.isFinite(Number(peak.value))) return points;
  const width = stepMinutes * 60_000;
  const bucket = Math.floor(peak.time.getTime() / width) * width;
  return points.map(point => new Date(point.observedAt).getTime() === bucket
    ? { ...point, rawMaximum: { observedAt: peak.time, value: Number(peak.value) } }
    : point);
}

app.get('/history', requireAuth, async (req, res) => {
  try {
    const { sectionId, metric } = req.query;
    const section = await getSectionById(sectionId, getOrganizationId(req));
    if (!section) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown sectionId' } });

    const column = METRIC_TO_COLUMN[metric] || (metric === 'vpd' ? 'vpd' : null);
    if (!column) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Unknown metric' } });

    const from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 86400000);
    const to = req.query.to ? new Date(req.query.to) : new Date();
    const maxRangeMs = 31 * 24 * 60 * 60 * 1000;
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to <= from) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid history date range' } });
    }
    if (to.getTime() - from.getTime() > maxRangeMs) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'History is limited to 31 days per request' } });
    }
    const requestedStepMinutes = Number(req.query.stepMinutes || 5);
    const allowedStepMinutes = new Set([5, 10, 60, 240]);
    const stepMinutes = allowedStepMinutes.has(requestedStepMinutes) ? requestedStepMinutes : 5;
    const bucketSeconds = stepMinutes * 60;

    const historyScope = await getSectionHistoryScope(section.id, getOrganizationId(req), { includeArchived: true });
    const sectionDevEuis = historyScope.allDevEuis;
    if (!sectionDevEuis.length) {
      return res.status(404).json({ error: { code: 'NO_NODES', message: 'No nodes registered in this section' } });
    }
    const requestedDevEui = req.query.devEui ? normalizeDevEui(req.query.devEui) : '';
    if (requestedDevEui && !/^[0-9a-f]{16}$/.test(requestedDevEui)) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid devEui' } });
    }
    if (requestedDevEui && !sectionDevEuis.includes(requestedDevEui)) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Node is not assigned to this section' } });
    }
    const historyContexts = historyScope.contexts;
    const contextForNode = (devEui) => publicMeasurementContextForMetric(historyContexts.get(devEui), metric);
    const requestedMeasurementContext = requestedDevEui ? contextForNode(requestedDevEui) : null;
    const devEuis = requestedDevEui
      ? [requestedDevEui]
      : aggregateHistoryDevEuis(historyScope, metric);

    if (!devEuis.length) {
      return res.json({
        sectionId, devEui: null, metric, unit: METRIC_UNITS[metric] || '',
        aggregation: `section_${metric === 'lux' ? 'peak' : 'average'}_${stepMinutes}m`,
        stepMinutes, points: [], revision: `history-${Date.now()}`
      });
    }

    const bucketExpression = `to_timestamp(floor(extract(epoch FROM time) / ${bucketSeconds}) * ${bucketSeconds})`;
    let points;
    const rollupPoints = await getMeasurementRollupSeries(devEuis, metric, from, to, stepMinutes, { historyScope });

    if (rollupPoints) {
      points = rollupPoints.map((point) => ({
        observedAt: point.observedAt,
        receivedAt: point.observedAt,
        value: point.value,
        detectedLate: false
      }));
    } else if (metric === 'vpd') {
      const { rows } = await query(requestedDevEui
        ? `SELECT ${bucketExpression} AS observed_at,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY ${VPD_SQL_EXPRESSION}) AS value
           FROM measurements
           WHERE dev_eui = ANY($1)
             AND time BETWEEN $2 AND $3 AND ${HISTORY_SECTION_FILTER}
             AND temperature IS NOT NULL
             AND humidity IS NOT NULL
             AND ${historicalSensorPresenceCondition('sht45')}
             AND ${validVpdSqlCondition()}
           GROUP BY observed_at
           ORDER BY observed_at ASC`
        : `WITH node_values AS (
             SELECT ${bucketExpression} AS observed_at,
                    dev_eui,
                    AVG(${VPD_SQL_EXPRESSION}) AS value
             FROM measurements
             WHERE dev_eui = ANY($1)
               AND time BETWEEN $2 AND $3 AND ${HISTORY_SECTION_FILTER}
               AND temperature IS NOT NULL
               AND humidity IS NOT NULL
               AND ${historicalSensorPresenceCondition('sht45')}
               AND ${validVpdSqlCondition()}
             GROUP BY observed_at, dev_eui
           )
           SELECT observed_at, AVG(value) AS value
           FROM node_values
           GROUP BY observed_at
           ORDER BY observed_at ASC`,
        historyQueryParams(devEuis, from, to, historyScope));
      points = rows.map((row) => ({
        observedAt: row.observed_at,
        receivedAt: row.observed_at,
        value: Number(row.value),
        detectedLate: false
      }));
    } else {
      const presence = historyPresenceCondition(metric);
      // Section history gives every reporting Node equal weight. Light remains
      // a peak signal because averaging would hide short photoperiod events.
      const aggregation = metric === 'lux'
        ? `MAX(${column})`
        : `percentile_cont(0.5) WITHIN GROUP (ORDER BY ${column})`;
      const { rows } = await query(!requestedDevEui && metric !== 'lux'
        ? `WITH node_values AS (
             SELECT ${bucketExpression} AS observed_at,
                    dev_eui,
                    AVG(${column}) AS value
             FROM measurements
             WHERE dev_eui = ANY($1)
               AND time BETWEEN $2 AND $3 AND ${HISTORY_SECTION_FILTER}
               AND ${column} IS NOT NULL
               AND ${presence}
             GROUP BY observed_at, dev_eui
           )
           SELECT observed_at, AVG(value) AS value
           FROM node_values
           GROUP BY observed_at
           ORDER BY observed_at ASC`
        : `SELECT ${bucketExpression} AS observed_at,
                  ${aggregation} AS value
           FROM measurements
           WHERE dev_eui = ANY($1)
             AND time BETWEEN $2 AND $3 AND ${HISTORY_SECTION_FILTER}
             AND ${column} IS NOT NULL
             AND ${presence}
           GROUP BY observed_at
           ORDER BY observed_at ASC`,
        historyQueryParams(devEuis, from, to, historyScope));
      points = rows.map((row) => ({
        observedAt: row.observed_at,
        receivedAt: row.observed_at,
        value: Number(row.value),
        detectedLate: false
      }));
    }

    res.json({
      sectionId,
      devEui: requestedDevEui || null,
      measurementContext: requestedMeasurementContext,
      metric,
      unit: METRIC_UNITS[metric] || '',
      aggregation: `${requestedDevEui ? 'node' : metric === 'lux' ? 'section_peak' : 'section_average'}_${stepMinutes}m`,
      stepMinutes,
      points: withHistoryGaps(req.query.includeMaximum === 'true'
        ? await addMeasuredMaximum(points, devEuis, metric, from, to, stepMinutes, historyScope)
        : points, metric, stepMinutes),
      revision: `history-${Date.now()}`
    });
  } catch (e) {
    console.error('[api] /history:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

const ANALYTICS_STEP_MINUTES = new Set([10, 60, 240]);

function parseAnalyticsWindow(req) {
  const from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 24 * 60 * 60 * 1000);
  const to = req.query.to ? new Date(req.query.to) : new Date();
  const maxRangeMs = 31 * 24 * 60 * 60 * 1000;
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to <= from) {
    const error = new Error('Invalid analytics date range');
    error.status = 400;
    throw error;
  }
  if (to.getTime() - from.getTime() > maxRangeMs) {
    const error = new Error('Analytics are limited to 31 days per request');
    error.status = 400;
    throw error;
  }
  const requestedStep = Number(req.query.stepMinutes || 60);
  const stepMinutes = ANALYTICS_STEP_MINUTES.has(requestedStep) ? requestedStep : 60;
  return { from, to, stepMinutes };
}

function metricAnalyticsRule(metric, profileMetrics) {
  const scoreRule = buildScoreRules(profileMetrics)[metric];
  if (scoreRule) return scoreRule;
  const profileMetric = profileMetrics?.[metric];
  if (!profileMetric || !Array.isArray(profileMetric.optimal) || !Array.isArray(profileMetric.critical)) return null;
  return {
    optimal: profileMetric.optimal.map(Number),
    warning: Array.isArray(profileMetric.warning) ? profileMetric.warning.map(Number) : profileMetric.optimal.map(Number),
    critical: profileMetric.critical.map(Number)
  };
}

function analyticsStateForValue(value, rule) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || !rule) return 'unavailable';
  if (numeric < rule.critical[0] || numeric > rule.critical[1]) return 'critical';
  if (numeric < rule.optimal[0] || numeric > rule.optimal[1]) return 'warning';
  return 'optimal';
}

async function getMetricHistoryBuckets(devEuis, metric, from, to, stepMinutes, historyScope, options = {}) {
  const column = METRIC_TO_COLUMN[metric] || (metric === 'vpd' ? 'vpd' : null);
  if (!column || !devEuis.length) return options.includeHourly ? { points: [], hourly: [] } : [];
  const rollupPoints = await getMeasurementRollupSeries(devEuis, metric, from, to, stepMinutes, { ...options, historyScope });
  if (rollupPoints) return rollupPoints;
  const bucketSeconds = stepMinutes * 60;
  const bucketExpression = `to_timestamp(floor(extract(epoch FROM time) / ${bucketSeconds}) * ${bucketSeconds})`;

  if (metric === 'vpd') {
    const { rows } = await query(
      `WITH node_values AS (
         SELECT ${bucketExpression} AS observed_at,
                dev_eui,
                AVG(${VPD_SQL_EXPRESSION}) AS value
         FROM measurements
         WHERE dev_eui = ANY($1)
           AND time BETWEEN $2 AND $3 AND ${HISTORY_SECTION_FILTER}
           AND temperature IS NOT NULL AND humidity IS NOT NULL
           AND ${historicalSensorPresenceCondition('sht45')}
           AND ${validVpdSqlCondition()}
         GROUP BY observed_at, dev_eui
       )
       SELECT observed_at, AVG(value) AS value
       FROM node_values
       GROUP BY observed_at
       ORDER BY observed_at ASC`,
      historyQueryParams(devEuis, from, to, historyScope)
    );
    return rows.map((row) => ({ observedAt: row.observed_at, value: Number(row.value) }));
  }

  const presence = historyPresenceCondition(metric);
  const useLuxPeak = metric === 'lux' && options.luxAggregation !== 'average';
  const { rows } = await query(useLuxPeak
    ? `SELECT ${bucketExpression} AS observed_at, MAX(${column}) AS value
       FROM measurements
       WHERE dev_eui = ANY($1)
         AND time BETWEEN $2 AND $3 AND ${HISTORY_SECTION_FILTER}
         AND ${column} IS NOT NULL
         AND ${presence}
       GROUP BY observed_at
       ORDER BY observed_at ASC`
    : `WITH node_values AS (
         SELECT ${bucketExpression} AS observed_at,
                dev_eui,
                AVG(${column}) AS value
         FROM measurements
         WHERE dev_eui = ANY($1)
           AND time BETWEEN $2 AND $3 AND ${HISTORY_SECTION_FILTER}
           AND ${column} IS NOT NULL
           AND ${presence}
         GROUP BY observed_at, dev_eui
       )
       SELECT observed_at, AVG(value) AS value
       FROM node_values
       GROUP BY observed_at
       ORDER BY observed_at ASC`,
    historyQueryParams(devEuis, from, to, historyScope));
  return rows.map((row) => ({ observedAt: row.observed_at, value: Number(row.value) }));
}

async function getTelemetryEvents(devEuis, from, to, historyScope) {
  // Keep the compact projection ahead of the sort without materializing it.
  // Expand matching rows into individual events after the window scan.
  // The preceding observation also determines cadence and assignment continuity.
  const { rows } = await query(
    `WITH raw_samples AS NOT MATERIALIZED (
       SELECT m.time, m.dev_eui, m.profile,
              COALESCE(${HISTORY_SECTION_FILTER}, false) AS in_section,
              lower(COALESCE(raw_object->'error_flags'->>'last_tx_failed', '')) IN ('true', '1') AS tx_failed,
              btrim(raw_object->>'expected_uplink_interval_s') AS interval_text
       FROM measurements m
       WHERE m.dev_eui = ANY($1) AND time BETWEEN $2 AND $3
       OFFSET 0
     ), samples AS (
       SELECT *,
              LAG(in_section) OVER node_window AS previously_in_section,
              LAG(profile) OVER node_window AS previous_profile,
              LAG(tx_failed) OVER node_window AS previous_tx_failed,
              LAG(time) OVER node_window AS previous_time,
              LAG(interval_text) OVER node_window AS previous_interval
       FROM raw_samples
       WINDOW node_window AS (PARTITION BY dev_eui ORDER BY time ASC)
     ), event_candidates AS MATERIALIZED (
       SELECT *
       FROM (
         SELECT time, dev_eui, profile, previous_profile, previous_time,
                previously_in_section AND previous_profile <> '' AND profile <> ''
                  AND previous_profile <> profile AS mode_changed,
                CASE WHEN previously_in_section AND time > previous_time THEN
                  date_part('epoch', time - previous_time) > 3 * COALESCE(
                    CASE previous_interval
                      WHEN '300' THEN 300::double precision
                      ELSE CASE WHEN previous_interval ~ '^[+]?[0-9]+([.][0-9]+)?$'
                        THEN NULLIF(previous_interval::double precision, 0) END
                    END, 300)
                END AS delivery_gap,
                tx_failed AND NOT COALESCE(previous_tx_failed, false) AS transmission_failed
         FROM samples
         WHERE in_section
       ) candidates
       WHERE mode_changed OR delivery_gap OR transmission_failed
     ), events AS (
       SELECT time AS occurred_at, event.event_order, event.type, event.severity,
              dev_eui, event.from_profile, event.to_profile, event.duration_minutes
       FROM event_candidates
       CROSS JOIN LATERAL (VALUES
         (1, 'reporting_mode_changed', 'info', previous_profile, profile, NULL::integer, mode_changed),
         (2, 'delivery_gap', 'warning', NULL, NULL,
          CASE WHEN delivery_gap THEN ROUND(EXTRACT(EPOCH FROM (time - previous_time)) / 60)::integer END, delivery_gap),
         (3, 'transmission_failed', 'warning', NULL, NULL, NULL::integer, transmission_failed)
       ) AS event(event_order, type, severity, from_profile, to_profile, duration_minutes, matched)
       WHERE event.matched
     ), latest AS (
       SELECT * FROM events ORDER BY occurred_at DESC, event_order DESC LIMIT 80
     )
     SELECT occurred_at, type, severity, dev_eui, from_profile, to_profile, duration_minutes
     FROM latest
     ORDER BY occurred_at ASC, event_order ASC`,
    historyQueryParams(devEuis, from, to, historyScope)
  );
  return rows.map((row) => ({
    occurredAt: row.occurred_at,
    type: row.type,
    severity: row.severity,
    devEui: normalizeDevEui(row.dev_eui),
    ...(row.from_profile ? { from: row.from_profile } : {}),
    ...(row.to_profile ? { to: row.to_profile } : {}),
    ...(row.duration_minutes != null ? { durationMinutes: Number(row.duration_minutes) } : {})
  }));
}

async function getReportingModeTimeline(devEuis, from, to, historyScope, assignments) {
  const entries = assignments.filter(event => event.assigned && !event.initial)
  const { rows } = await query(
    `WITH entries AS (
       SELECT "devEui" AS dev_eui, "occurredAt" AS occurred_at
       FROM jsonb_to_recordset($6::jsonb) AS entry("devEui" text, "occurredAt" timestamptz)
     ), seed_samples AS (
       SELECT DISTINCT ON (m.dev_eui) m.time, m.dev_eui, m.profile
       FROM measurements m
       WHERE m.dev_eui = ANY($1)
         AND m.time < $2 AND ${HISTORY_SECTION_FILTER}
         AND NULLIF(btrim(m.profile), '') IS NOT NULL
       ORDER BY m.dev_eui, m.time DESC
     ), window_samples AS (
       SELECT m.time, m.dev_eui, m.profile
       FROM measurements m
       WHERE m.dev_eui = ANY($1)
         AND m.time BETWEEN $2 AND $3 AND ${HISTORY_SECTION_FILTER}
         AND NULLIF(btrim(m.profile), '') IS NOT NULL
     ), raw_samples AS (
       SELECT * FROM seed_samples
       UNION ALL
       SELECT * FROM window_samples
     ), samples AS (
       SELECT time,
              dev_eui,
              profile,
              LAG(profile) OVER node_window AS previous_profile,
              LAG(time) OVER node_window AS previous_time,
              ROW_NUMBER() OVER node_window AS sample_order
       FROM raw_samples
       WINDOW node_window AS (PARTITION BY dev_eui ORDER BY time ASC)
     ), marked_samples AS (
       SELECT *, EXISTS (
         SELECT 1 FROM entries
         WHERE entries.dev_eui=samples.dev_eui AND entries.occurred_at <= samples.time
           AND (samples.previous_time IS NULL OR entries.occurred_at > samples.previous_time)
       ) AS first_after_assignment
       FROM samples
     )
     SELECT CASE WHEN sample_order=1 THEN GREATEST(time, $2) ELSE time END AS occurred_at,
            dev_eui,
            previous_profile,
            profile,
            (sample_order=1 OR first_after_assignment) AS initial
     FROM marked_samples
     WHERE sample_order=1 OR previous_profile IS DISTINCT FROM profile OR first_after_assignment
     ORDER BY dev_eui ASC, occurred_at ASC
     LIMIT 1000`,
    [...historyQueryParams(devEuis, from, to, historyScope), JSON.stringify(entries)]
  );
  return rows.map((row) => ({
    occurredAt: row.occurred_at,
    devEui: normalizeDevEui(row.dev_eui),
    mode: row.profile,
    initial: row.initial === true,
    ...(row.previous_profile ? { from: row.previous_profile } : {})
  }));
}

async function getReportingModeAssignments(organizationId, sectionId, devEuis, from, to) {
  const { rows } = await query(
    `WITH seed AS (
       SELECT h.id, h.recorded_at, n.dev_eui, h.operation, h.snapshot
       FROM unnest($3::text[]) AS n(dev_eui)
       CROSS JOIN LATERAL (
         SELECT id, recorded_at, operation, snapshot
         FROM diagnostic_metadata_history
         WHERE organization_id=$1 AND entity='nodes' AND entity_id=n.dev_eui
           AND recorded_at < $4
         ORDER BY recorded_at DESC, id DESC
         LIMIT 1
       ) h
     ), snapshots AS (
       SELECT * FROM seed
       UNION ALL
       SELECT id, recorded_at, entity_id, operation, snapshot
       FROM diagnostic_metadata_history
       WHERE organization_id=$1 AND entity='nodes' AND entity_id=ANY($3::text[])
         AND recorded_at BETWEEN $4 AND $5
     ), membership AS (
       SELECT id, recorded_at, dev_eui, operation,
              COALESCE(operation <> 'DELETE' AND snapshot->>'section_id' = $2, false) AS assigned
       FROM snapshots
     ), changes AS (
       SELECT *, LAG(assigned) OVER (PARTITION BY dev_eui ORDER BY recorded_at, id) AS previous
       FROM membership
     )
     SELECT dev_eui, recorded_at, assigned,
            (recorded_at < $4 OR (previous IS NULL AND operation <> 'INSERT')) AS initial
     FROM changes
     WHERE previous IS DISTINCT FROM assigned
     ORDER BY recorded_at, id`,
    [organizationId, sectionId, devEuis, from, to]
  );
  return rows.map(({ dev_eui, recorded_at, assigned, initial }) => ({
    devEui: normalizeDevEui(dev_eui), occurredAt: recorded_at, assigned, initial
  }));
}

async function measureAnalyticsSource(work) {
  const startedAt = performance.now();
  const value = await work();
  return { value, durationMs: performance.now() - startedAt };
}

app.get('/analytics/section', requireAuth, async (req, res) => {
  const timing = createServerTiming();
  timing.add('auth', req.authDurationMs, 'session');
  try {
    const organizationId = getOrganizationId(req);
    const section = await getSectionById(req.query.sectionId, organizationId);
    const metric = String(req.query.metric || '');
    if (!section) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown sectionId' } });
    if (!(METRIC_TO_COLUMN[metric] || metric === 'vpd')) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Unknown analytics metric' } });
    }
    const { from, to, stepMinutes } = parseAnalyticsWindow(req);
    const { rows: profileRows } = await query(
      `SELECT metrics FROM crop_profiles WHERE organization_id=$1 AND id=$2 LIMIT 1`,
      [organizationId, section.crop_profile]
    );
    const rule = metricAnalyticsRule(metric, profileRows[0]?.metrics || {});
    if (!rule) return res.status(400).json({ error: { code: 'UNCONFIGURED_METRIC', message: 'This metric has no profile ranges' } });
    const historyScope = await getSectionHistoryScope(section.id, organizationId, { includeArchived: true });
    if (!historyScope.allDevEuis.length) return res.status(404).json({ error: { code: 'NO_NODES', message: 'No nodes registered in this section' } });
    const devEuis = aggregateHistoryDevEuis(historyScope, metric);
    timing.mark('setup', 'section and profile');

    const includeHourly = stepMinutes > 60;
    const pointsPromise = measureAnalyticsSource(
      () => getMetricHistoryBuckets(devEuis, metric, from, to, stepMinutes, historyScope, { includeHourly })
    );
    const heatmapPointsPromise = stepMinutes >= 60
      ? pointsPromise
      : measureAnalyticsSource(() => getMetricHistoryBuckets(devEuis, metric, from, to, 60, historyScope));
    const eventsPromise = measureAnalyticsSource(() => getTelemetryEvents(historyScope.allDevEuis, from, to, historyScope));
    const includeReportingModes = String(req.query.includeReportingModes || '').trim().toLowerCase() === 'true';
    const reportingModesPromise = includeReportingModes
      ? measureAnalyticsSource(async () => {
        const assignments = await getReportingModeAssignments(organizationId, section.id, historyScope.allDevEuis, from, to);
        const modes = await getReportingModeTimeline(historyScope.allDevEuis, from, to, historyScope, assignments);
        return [modes, assignments];
      })
      : Promise.resolve({ value: [[], []], durationMs: 0 });
    const [pointsResult, heatmapResult, eventsResult, reportingModesResult] = await Promise.all([
      pointsPromise,
      heatmapPointsPromise,
      eventsPromise,
      reportingModesPromise
    ]);
    timing.mark('history', 'history and events');
    timing.add('series', pointsResult.durationMs, 'trend buckets');
    timing.add(
      'heatmap',
      stepMinutes >= 60 ? 0 : heatmapResult.durationMs,
      stepMinutes === 60 ? 'reused' : includeHourly ? 'included in series' : 'hour buckets'
    );
    timing.add('events', eventsResult.durationMs, 'filtered in database');
    timing.add('modes', reportingModesResult.durationMs, 'reporting mode timeline');
    const points = includeHourly ? pointsResult.value.points : pointsResult.value;
    const heatmapPoints = includeHourly ? pointsResult.value.hourly : heatmapResult.value;
    const events = eventsResult.value;
    const [reportingModes, reportingModeAssignments] = reportingModesResult.value;
    const minutesByState = { optimal: 0, warning: 0, critical: 0 };
    points.forEach((point) => {
      const state = analyticsStateForValue(point.value, rule);
      const bucketStart = new Date(point.observedAt).getTime();
      const bucketEnd = bucketStart + stepMinutes * 60_000;
      const coveredStart = Math.max(from.getTime(), bucketStart);
      const coveredEnd = Math.min(to.getTime(), bucketEnd);
      const coveredBucketMinutes = Math.max(0, (coveredEnd - coveredStart) / 60_000);
      if (state in minutesByState) minutesByState[state] += coveredBucketMinutes;
    });
    const expectedMinutes = (to.getTime() - from.getTime()) / 60_000;
    const coveredMinutes = Object.values(minutesByState).reduce((total, value) => total + value, 0);
    timing.mark('compute', 'analytics model');

    timing.apply(res);
    res.json({
      sectionId: section.id,
      metric,
      unit: METRIC_UNITS[metric] || '',
      from: from.toISOString(),
      to: to.toISOString(),
      stepMinutes,
      ranges: { optimal: rule.optimal, warning: rule.warning, critical: rule.critical },
      timeInTarget: {
        ...minutesByState,
        unavailable: Math.max(0, expectedMinutes - coveredMinutes),
        coveredMinutes,
        expectedMinutes
      },
      heatmap: heatmapPoints.map((point) => ({ ...point, state: analyticsStateForValue(point.value, rule) })),
      events,
      reportingModes,
      reportingModeAssignments
    });
  } catch (e) {
    console.error('[api] /analytics/section:', e.message);
    res.status(e.status || 500).json({ error: { code: e.status ? 'VALIDATION_ERROR' : 'DB_ERROR', message: e.message } });
  }
});

function parseClockMinutes(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

function localClockMinutes(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return Number(values.hour) * 60 + Number(values.minute);
}

function isScheduledLightMinute(minute, start, end) {
  if (start === end) return true;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

function summarizeDynamics(points, definition) {
  const clean = points.filter((point) => normalizeTelemetryNumber(point.value) !== null);
  if (!clean.length) return null;
  const start = Number(clean[0].value);
  const end = Number(clean[clean.length - 1].value);
  const values = clean.map((point) => Number(point.value));
  return {
    start,
    end,
    delta: end - start,
    min: Math.min(...values),
    max: Math.max(...values),
    direction: Math.abs(end - start) <= Math.max(10 ** -(Number(definition?.decimals) || 0), 0.01)
      ? 'stable'
      : end > start ? 'rising' : 'falling'
  };
}

app.get('/analytics/dynamics', requireAuth, async (req, res) => {
  try {
    const organizationId = getOrganizationId(req);
    const section = await getSectionById(req.query.sectionId, organizationId);
    if (!section) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown sectionId' } });
    const to = new Date();
    const from = new Date(to.getTime() - 24 * 60 * 60 * 1000);
    const stepMinutes = 10;
    const { rows: profileRows } = await query(
      `SELECT metrics FROM crop_profiles WHERE organization_id=$1 AND id=$2 LIMIT 1`,
      [organizationId, section.crop_profile]
    );
    const profileMetrics = profileRows[0]?.metrics || {};
    const historyScope = await getSectionHistoryScope(section.id, organizationId, { includeArchived: false });
    if (!historyScope.allDevEuis.length) return res.status(404).json({ error: { code: 'NO_NODES', message: 'No nodes registered in this section' } });

    const metricIds = Object.keys(profileMetrics)
      .filter((metricId) => metricId !== 'batteryLevel' && (METRIC_TO_COLUMN[metricId] || metricId === 'vpd'));
    const histories = Object.fromEntries(await Promise.all(metricIds.map(async (metricId) => [
      metricId,
      await getMetricHistoryBuckets(
        aggregateHistoryDevEuis(historyScope, metricId),
        metricId,
        from,
        to,
        stepMinutes,
        historyScope,
        { luxAggregation: 'average' }
      )
    ])));
    const metrics = Object.fromEntries(metricIds.map((metricId) => [
      metricId,
      summarizeDynamics(histories[metricId], profileMetrics[metricId])
    ]).filter(([, summary]) => summary));

    const valuesByBucket = new Map();
    Object.entries(histories).forEach(([metricId, points]) => {
      if (metricId === 'lux') return;
      points.forEach((point) => {
        const key = new Date(point.observedAt).toISOString();
        if (!valuesByBucket.has(key)) valuesByBucket.set(key, {});
        valuesByBucket.get(key)[metricId] = Number(point.value);
      });
    });
    const scorePoints = [...valuesByBucket.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([observedAt, values]) => ({
      observedAt,
      ...buildScoreFromMetricValues(values, profileMetrics)
    })).filter((point) => Number.isFinite(point.score));
    const scoreValues = scorePoints.map((point) => point.score);
    const score = scorePoints.length ? {
      start: scorePoints[0].score,
      end: scorePoints[scorePoints.length - 1].score,
      delta: scorePoints[scorePoints.length - 1].score - scorePoints[0].score,
      min: Math.min(...scoreValues),
      max: Math.max(...scoreValues),
      direction: scorePoints[scorePoints.length - 1].score === scorePoints[0].score
        ? 'stable'
        : scorePoints[scorePoints.length - 1].score > scorePoints[0].score ? 'improving' : 'declining'
    } : null;

    const luxDefinition = profileMetrics.lux || {};
    const schedule = luxDefinition.lightingSchedule || {};
    const scheduleStart = parseClockMinutes(schedule.start);
    const scheduleEnd = parseClockMinutes(schedule.end);
    const scheduleEnabled = schedule.enabled === true && scheduleStart !== null && scheduleEnd !== null;
    const timeZone = String(schedule.timeZone || 'Europe/Vilnius');
    const darkThresholdLux = Math.max(0, Number(schedule.darkThresholdLux) || 100);
    let lighting = { configured: false };
    if (scheduleEnabled && histories.lux?.length) {
      let expectedLightBuckets = 0;
      let observedExpectedLightBuckets = 0;
      let achievedLightBuckets = 0;
      let targetBuckets = 0;
      let unexpectedDarkBuckets = 0;
      let nightLightBuckets = 0;
      let luxSeconds = 0;
      for (let cursor = new Date(Math.floor(from.getTime() / (stepMinutes * 60000)) * stepMinutes * 60000); cursor < to; cursor = new Date(cursor.getTime() + stepMinutes * 60000)) {
        if (isScheduledLightMinute(localClockMinutes(cursor, timeZone), scheduleStart, scheduleEnd)) expectedLightBuckets += 1;
      }
      histories.lux.forEach((point) => {
        const expectedLight = isScheduledLightMinute(localClockMinutes(new Date(point.observedAt), timeZone), scheduleStart, scheduleEnd);
        const value = Number(point.value);
        if (expectedLight) {
          observedExpectedLightBuckets += 1;
          if (value > darkThresholdLux) achievedLightBuckets += 1;
          else unexpectedDarkBuckets += 1;
          if (value >= Number(luxDefinition.optimal?.[0]) && value <= Number(luxDefinition.optimal?.[1])) targetBuckets += 1;
        } else if (value > darkThresholdLux) {
          nightLightBuckets += 1;
        }
        luxSeconds += Math.max(0, value) * stepMinutes * 60;
      });
      const nowMinute = localClockMinutes(to, timeZone);
      const currentPhase = isScheduledLightMinute(nowMinute, scheduleStart, scheduleEnd) ? 'light' : 'dark';
      const latestLux = Number(histories.lux[histories.lux.length - 1]?.value);
      lighting = {
        configured: true,
        schedule: { start: schedule.start, end: schedule.end, timeZone, darkThresholdLux },
        currentPhase,
        currentState: currentPhase === 'dark'
          ? latestLux <= darkThresholdLux ? 'expected_darkness' : 'unexpected_light'
          : latestLux <= darkThresholdLux ? 'critical_darkness' : analyticsStateForValue(latestLux, metricAnalyticsRule('lux', profileMetrics)),
        expectedLightHours: expectedLightBuckets * stepMinutes / 60,
        achievedLightHours: achievedLightBuckets * stepMinutes / 60,
        photoperiodAchievedPct: observedExpectedLightBuckets ? Math.round(achievedLightBuckets / observedExpectedLightBuckets * 100) : null,
        timeInLightTargetPct: observedExpectedLightBuckets ? Math.round(targetBuckets / observedExpectedLightBuckets * 100) : null,
        expectedLightDataCoveragePct: expectedLightBuckets ? Math.round(observedExpectedLightBuckets / expectedLightBuckets * 100) : null,
        unexpectedDarkMinutes: unexpectedDarkBuckets * stepMinutes,
        nightLightMinutes: nightLightBuckets * stepMinutes,
        approximateDli: Number((luxSeconds * 0.0185 / 1e6).toFixed(2)),
        dliIsApproximate: true
      };
    }

    res.json({ sectionId: section.id, from: from.toISOString(), to: to.toISOString(), stepMinutes, scoreModelVersion: SCORE_MODEL_VERSION, score, metrics, lighting });
  } catch (e) {
    console.error('[api] /analytics/dynamics:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.get('/analytics/site-comparison', requireAuth, async (req, res) => {
  try {
    const organizationId = getOrganizationId(req);
    const areaId = String(req.query.areaId || '');
    const metric = String(req.query.metric || '');
    if (!(METRIC_TO_COLUMN[metric] || metric === 'vpd')) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Unknown comparison metric' } });
    }
    const { from, to, stepMinutes } = parseAnalyticsWindow(req);
    const requestedSectionIds = String(req.query.sectionIds || '').split(',').map((id) => id.trim()).filter(Boolean);
    if (!areaId || !requestedSectionIds.length || requestedSectionIds.length > 6) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Choose between one and six zones to compare' } });
    }
    const { rows: sectionRows } = await query(
      `SELECT id, name FROM sections
       WHERE organization_id=$1 AND area_id=$2 AND id = ANY($3)
       ORDER BY created_at ASC`,
      [organizationId, areaId, requestedSectionIds]
    );
    if (!sectionRows.length) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No matching zones found' } });
    const devEuisBySection = await Promise.all(sectionRows.map(async (section) => {
      const historyScope = await getSectionHistoryScope(section.id, organizationId, { includeArchived: true });
      return { section, historyScope, devEuis: aggregateHistoryDevEuis(historyScope, metric) };
    }));
    const series = await Promise.all(devEuisBySection.filter((item) => item.devEuis.length).map(async ({ section, devEuis, historyScope }) => {
      const points = await getMetricHistoryBuckets(devEuis, metric, from, to, stepMinutes, historyScope);
      return {
        sectionId: section.id,
        sectionName: section.name,
        points: withHistoryGaps(req.query.includeMaximum === 'true'
          ? await addMeasuredMaximum(points, devEuis, metric, from, to, stepMinutes, historyScope)
          : points, metric, stepMinutes)
      };
    }));
    res.json({ areaId, metric, unit: METRIC_UNITS[metric] || '', from: from.toISOString(), to: to.toISOString(), stepMinutes, series });
  } catch (e) {
    console.error('[api] /analytics/site-comparison:', e.message);
    res.status(e.status || 500).json({ error: { code: e.status ? 'VALIDATION_ERROR' : 'DB_ERROR', message: e.message } });
  }
});




function csvEscape(value) {
  let text = String(value ?? '');
  // Prevent spreadsheet applications from interpreting customer-supplied text as formulas.
  if (typeof value !== 'number' && /^\s*[=+\-@]/.test(text)) text = `'${text}`;
  return /[;"\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const exportDateTimeFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Vilnius',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
});

function formatExportDateTime(value) {
  const formatted = exportDateTimeFormatter.format(value).replace(',', '');
  const [date = '', time = ''] = formatted.split(' ');
  return { date, time };
}

function formatExportValue(value) {
  return Number(value).toLocaleString('en-US', {
    useGrouping: false,
    maximumFractionDigits: 3
  });
}

const EXPORT_METRIC_LABELS = {
  ...METRIC_LABELS,
  ec: 'Nutrient solution EC',
  ph: 'Nutrient solution pH',
  soilEc: 'Substrate EC'
};

const EXPORT_METRIC_UNITS = {
  ...METRIC_UNITS,
  lux: 'lx'
};

function getExportMetricValue(row, metric) {
  if (metric === 'vpd') return calcVPD(row.temperature, row.humidity);
  return row[METRIC_TO_COLUMN[metric]];
}

function rowReportsExportMetric(row, metric) {
  return measurementReportsMetric(row, metric)
    && normalizeTelemetryNumber(getExportMetricValue(row, metric)) !== null;
}

app.get('/history/moved-nodes', requireAuth, async (req, res) => {
  try {
    const organizationId = getOrganizationId(req);
    const areaId = String(req.query.areaId || '').trim();
    const { from, to } = parseAnalyticsWindow(req);
    const { rows } = await query(
      `SELECT dc.node_id, dc.section_id,
              COALESCE(s.name, dc.snapshot->>'sectionName') AS section_name,
              COALESCE(n.name, dc.snapshot->>'nodeName', dc.node_id) AS node_name,
              sample.*
       FROM diagnostic_contexts dc
       JOIN areas a ON a.organization_id=dc.organization_id AND a.id=dc.area_id
       LEFT JOIN sections s ON s.organization_id=dc.organization_id AND s.id=dc.section_id
       LEFT JOIN nodes n ON n.organization_id=dc.organization_id AND n.dev_eui=dc.node_id
       CROSS JOIN LATERAL (
         SELECT m.* FROM measurements m
         WHERE m.diagnostic_context_id=dc.id AND m.dev_eui=dc.node_id
           AND m.time BETWEEN $3 AND $4
         ORDER BY m.time DESC LIMIT 1
       ) sample
       WHERE dc.organization_id=$1 AND dc.area_id=$2
         AND (n.dev_eui IS NULL OR n.area_id IS DISTINCT FROM dc.area_id
           OR n.section_id IS DISTINCT FROM dc.section_id)`,
      [organizationId, areaId, from, to]
    );
    const sensors = new Map();
    const metrics = [...Object.keys(METRIC_TO_COLUMN), 'vpd'];
    for (const row of rows) {
      const key = JSON.stringify([row.node_id, row.section_id]);
      const sensor = sensors.get(key) || {
        devEui: row.node_id, name: row.node_name, sectionId: row.section_id, sectionName: row.section_name, metrics: new Set()
      };
      for (const metric of metrics) {
        if (rowReportsExportMetric(row, metric)) sensor.metrics.add(metric);
      }
      sensors.set(key, sensor);
    }
    res.json({ nodes: [...sensors.values()].map(sensor => ({ ...sensor, metrics: [...sensor.metrics] })) });
  } catch (e) {
    console.error('[api] /history/moved-nodes:', e.message);
    res.status(e.status || 500).json({ error: {
      code: e.status ? 'VALIDATION_ERROR' : 'DB_ERROR',
      message: e.status ? e.message : 'Could not load historical sensors'
    } });
  }
});

app.get('/exports/measurements.csv', requireAuth, async (req, res) => {
  try {
    const organizationId = getOrganizationId(req);
    const sectionId = String(req.query.sectionId || '').trim();
    const areaId = String(req.query.areaId || '').trim();
    if (Boolean(sectionId) === Boolean(areaId)) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Choose either one Section or one Area' } });
    }

    const from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 86400000);
    const to = req.query.to ? new Date(req.query.to) : new Date();
    const maxRangeMs = 31 * 24 * 60 * 60 * 1000;

    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to <= from) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid export date range' } });
    }
    if (to.getTime() - from.getTime() > maxRangeMs) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'CSV export is limited to 31 days' } });
    }

    let exportName;
    if (sectionId) {
      const section = await getSectionById(sectionId, organizationId);
      if (!section) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown sectionId' } });
      exportName = section.name;
    } else {
      const { rows: areaRows } = await query(
        `SELECT id, name FROM areas WHERE organization_id=$1 AND id=$2 LIMIT 1`,
        [organizationId, areaId]
      );
      if (!areaRows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown areaId' } });
      exportName = areaRows[0].name;
    }

    const availableExportMetrics = [...new Set([...Object.keys(METRIC_TO_COLUMN), 'vpd'])];
    const requestedMetrics = String(req.query.metrics || '').split(',').map((metric) => metric.trim()).filter(Boolean);
    const unknownMetrics = requestedMetrics.filter((metric) => !availableExportMetrics.includes(metric));
    if (unknownMetrics.length) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: `Unsupported export metrics: ${unknownMetrics.join(', ')}` } });
    }
    const selectedMetrics = requestedMetrics.length ? [...new Set(requestedMetrics)] : availableExportMetrics;
    const requestedResolution = String(req.query.resolution || '').trim().toLowerCase();
    if (requestedResolution && requestedResolution !== 'raw' && !/^\d+$/.test(requestedResolution)) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Unsupported export resolution' } });
    }
    const rawResolution = requestedResolution === 'raw';
    const requestedStep = requestedResolution || String(req.query.stepMinutes || '5');
    const stepMinutes = rawResolution ? null : Math.max(1, Math.min(1440, Number.parseInt(requestedStep, 10) || 5));
    const columns = new Set(selectedMetrics.map((metric) => METRIC_TO_COLUMN[metric]).filter(Boolean));
    if (selectedMetrics.includes('vpd')) {
      columns.add(METRIC_TO_COLUMN.airTemp);
      columns.add(METRIC_TO_COLUMN.humidity);
    }
    const selectedColumns = [...columns];
    const requestedDevEuis = [...new Set(String(req.query.devEuis || '').split(',').map(normalizeDevEui).filter(Boolean))];
    if (requestedDevEuis.length > 100) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Choose no more than 100 nodes per export' } });
    }
    const scopeColumn = areaId ? 'area_id' : 'section_id';
    const scopeId = areaId || sectionId;
    const { rows: eligibleNodes } = await query(
      `SELECT DISTINCT ON (dev_eui) dev_eui, node_name
       FROM (
         SELECT n.dev_eui, n.name AS node_name, 0 AS priority, n.created_at
         FROM nodes n WHERE n.organization_id=$1 AND n.${scopeColumn}=$2
         UNION ALL
         SELECT dc.node_id, dc.snapshot->>'nodeName', 1, dc.created_at
         FROM diagnostic_contexts dc WHERE dc.organization_id=$1 AND dc.${scopeColumn}=$2
       ) candidates
       WHERE ($3::text[] IS NULL OR dev_eui=ANY($3))
       ORDER BY dev_eui, priority, created_at DESC`,
      [organizationId, scopeId, requestedDevEuis.length ? requestedDevEuis : null]
    );
    if (requestedDevEuis.length && eligibleNodes.length !== requestedDevEuis.length) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'One or more selected nodes do not belong to this export scope' } });
    }
    const requestedNodes = requestedDevEuis.length ? eligibleNodes : [];

    const { rows } = await query(
      `WITH moved_nodes AS (
         SELECT DISTINCT dc.node_id
         FROM diagnostic_contexts dc
         LEFT JOIN nodes n ON n.dev_eui=dc.node_id AND n.organization_id=dc.organization_id
         WHERE dc.organization_id=$1 AND dc.node_id=ANY($5::text[])
           AND (n.dev_eui IS NULL OR n.section_id IS DISTINCT FROM dc.section_id
             OR n.area_id IS DISTINCT FROM dc.area_id)
       )
       SELECT m.time, m.dev_eui, m.profile, m.raw_object,
              COALESCE(n.name, dc.snapshot->>'nodeName', m.dev_eui) AS node_name,
              s.id AS section_id, COALESCE(s.name, dc.snapshot->>'sectionName', a.name, '') AS section_name,
              a.name AS area_name, moved.node_id IS NULL AS allow_carry,
              ${selectedColumns.map((column) => `m.${column}`).join(', ')}
       FROM measurements m
       LEFT JOIN diagnostic_contexts dc ON dc.organization_id=$1 AND dc.id=m.diagnostic_context_id
       LEFT JOIN nodes n ON n.organization_id=$1 AND n.dev_eui=m.dev_eui
       LEFT JOIN sections s ON s.organization_id=$1
         AND s.id=CASE WHEN m.diagnostic_context_id IS NULL THEN n.section_id ELSE dc.section_id END
       LEFT JOIN areas a ON a.organization_id=$1
         AND a.id=CASE WHEN m.diagnostic_context_id IS NULL THEN n.area_id ELSE dc.area_id END
       LEFT JOIN moved_nodes moved ON moved.node_id=m.dev_eui
       WHERE m.dev_eui=ANY($5::text[]) AND m.time BETWEEN $3 AND $4
         AND CASE WHEN m.diagnostic_context_id IS NULL THEN n.${scopeColumn} ELSE dc.${scopeColumn} END = $2
       ORDER BY m.time ASC, section_name ASC, node_name ASC, m.dev_eui ASC
       LIMIT 100001`,
      [organizationId, scopeId, from, to, eligibleNodes.map(node => node.dev_eui)]
    );

    if (rows.length > 100000) {
      return res.status(413).json({
        error: {
          code: 'EXPORT_TOO_LARGE',
          message: 'This export contains more than 100,000 readings. Choose a shorter date range.'
        }
      });
    }

    const exportRows = rows.filter((row) =>
      selectedMetrics.some((metric) => rowReportsExportMetric(row, metric))
    );
    if (!exportRows.length) {
      return res.status(404).json({ error: { code: 'NO_MEASUREMENTS', message: 'No measurements were found for the selected nodes, metrics and period' } });
    }
    const format = req.query.format === 'xlsx' ? 'xlsx' : 'csv';
    const tableLayout = format === 'xlsx' || req.query.layout === 'table';
    const safeExportName = String(exportName || sectionId || areaId).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'measurements';
    const filename = `neurocrop-${safeExportName}-${from.toISOString().slice(0, 10)}-to-${to.toISOString().slice(0, 10)}.${format}`;
    const bucketMs = stepMinutes * 60 * 1000;
    const buckets = new Map();
    if (!rawResolution && !(tableLayout && stepMinutes === 5)) {
      for (const row of exportRows) {
        const measuredAt = new Date(row.time).getTime();
        const bucketTime = Math.floor(measuredAt / bucketMs) * bucketMs;
        if (!buckets.has(bucketTime)) buckets.set(bucketTime, new Map());
        // Rows arrive chronologically; retain each node's latest reading within the bucket.
        buckets.get(bucketTime).set(row.dev_eui, row);
      }
    }

    if (tableLayout || rawResolution) {
      const lt = req.query.language === 'lt';
      const metricSheets = selectedMetrics.map(metric => {
        const definition = METRIC_DEFINITIONS[metric];
        const label = (lt ? definition?.labelLt : '') || EXPORT_METRIC_LABELS[metric] || metric;
        const unit = EXPORT_METRIC_UNITS[metric];
        return {
          name: unit ? `${label} (${unit})` : label,
          decimals: definition?.decimals ?? 3,
          carry: true,
          value: row => rowReportsExportMetric(row, metric) ? Number(getExportMetricValue(row, metric)) : null,
        };
      });
      if (req.query.diagnostics === 'true' || !tableLayout) {
        metricSheets.push(
          { name: lt ? 'Siuntimo režimas' : 'Reporting mode', value: row => row.profile || null },
          { name: lt ? 'Numatomas intervalas (s)' : 'Expected interval (s)', decimals: 0,
            value: row => normalizeTelemetryNumber(row.raw_object?.expected_uplink_interval_s) },
        );
      }
      const nodes = [...new Map((requestedNodes.length ? requestedNodes : exportRows).map(row => {
        const key = row.dev_eui.toLowerCase();
        return [key, { key, name: row.node_name || key }];
      })).values()].sort((left, right) =>
        left.name.localeCompare(right.name, lt ? 'lt' : 'en', { numeric: true }) || left.key.localeCompare(right.key)
      );
      const nameCounts = new Map();
      for (const { name } of nodes) nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
      const nodeHeaders = nodes.map(({ name, key }) => nameCounts.get(name) > 1 ? `${name} (${key})` : name);
      const nodeColumns = new Map(nodes.map(({ key }, index) => [key, index + 1]));
      const timeColumn = { header: lt ? 'Data ir laikas (Vilnius)' : 'Date and time (Vilnius)', width: 27 };
      const originalReadings = rawResolution ? groupOriginalReadings(exportRows, nodes.map(node => node.key)) : null;
      const tableTime = value => {
        const timestamp = new Date(value);
        const { date, time } = formatExportDateTime(timestamp);
        const milliseconds = timestamp.getUTCMilliseconds();
        const preciseTime = rawResolution && milliseconds ? `${time}.${String(milliseconds).padStart(3, '0')}` : time;
        // Excel serial values represent wall time without a time zone.
        if (format === 'xlsx') return new Date(`${date}T${preciseTime}Z`);
        return `${date} ${preciseTime}`;
      };
      const tableRows = function* (sheets) {
        if (originalReadings) {
          yield* originalExportRows(originalReadings, sheets, tableTime);
          return;
        }
        if (stepMinutes === 5) {
          for (const { time, values } of fiveMinuteExportRows(exportRows, nodeColumns, sheets, from.getTime(), to.getTime())) {
            values[0] = tableTime(time);
            yield values;
          }
          return;
        }
        for (const [bucketTime, nodeRows] of buckets) {
          const row = new Array(1 + nodes.length * sheets.length);
          row[0] = tableTime(bucketTime);
          let populated = false;
          for (const [key, reading] of nodeRows) {
            const column = nodeColumns.get(key.toLowerCase());
            if (!column) continue;
            sheets.forEach(({ value }, metricIndex) => {
              const measured = value(reading);
              if (measured === null || measured === undefined) return;
              row[1 + (column - 1) * sheets.length + metricIndex] = measured;
              populated = true;
            });
          }
          if (populated) yield row;
        }
      };
      const timeColumnForNode = name => {
        const header = `${name} · ${timeColumn.header}`;
        return { header, width: Math.min(255, Math.max(timeColumn.width, header.length + 5)) };
      };
      if (format === 'xlsx') {
        const { writeMeasurementWorkbook } = await import('./measurement-workbook.js');
        const sheets = metricSheets.map(sheet => ({
          name: sheet.name,
          columns: [
            ...(!rawResolution ? [timeColumn] : []),
            ...nodeHeaders.flatMap(header => [
              ...(rawResolution ? [timeColumnForNode(header)] : []),
              { header, width: Math.min(255, Math.max(20, header.length + 5)), decimals: sheet.decimals }
            ])
          ],
          rows: tableRows([sheet]),
          freezeFirstColumn: !rawResolution,
        }));
        const file = writeMeasurementWorkbook(sheets);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.send(file);
      }
      const tableHeaders = [
        ...(!rawResolution ? [timeColumn.header] : []),
        ...nodeHeaders.flatMap(header => [
          ...(rawResolution ? [timeColumnForNode(header).header] : []),
          ...metricSheets.map(sheet => `${header} · ${sheet.name}`)
        ])
      ];
      const tableLines = [tableHeaders.map(csvEscape).join(';')];
      for (const row of tableRows(metricSheets)) tableLines.push(row.map(csvEscape).join(';'));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(`\ufeffsep=;\r\n${tableLines.join('\r\n')}\r\n`);
    }
    const reportedMetricsByNode = new Map();
    for (const row of exportRows) {
      if (!reportedMetricsByNode.has(row.dev_eui)) reportedMetricsByNode.set(row.dev_eui, new Set());
      for (const metric of selectedMetrics) {
        if (rowReportsExportMetric(row, metric)) reportedMetricsByNode.get(row.dev_eui).add(metric);
      }
    }
    const nodeSeries = [...new Map(exportRows.map((row) => [row.dev_eui, {
      key: row.dev_eui,
      name: row.node_name || row.dev_eui,
      sectionName: row.section_name,
      metrics: selectedMetrics.filter((metric) => reportedMetricsByNode.get(row.dev_eui)?.has(metric))
    }])).values()].sort((left, right) =>
      left.sectionName.localeCompare(right.sectionName) || left.name.localeCompare(right.name)
    );
    const metricHeader = (metric) => {
      const label = String(EXPORT_METRIC_LABELS[metric] || metric).replaceAll('₂', '2');
      const unit = String(EXPORT_METRIC_UNITS[metric] || '').replaceAll('°C', 'deg C');
      return `${label}${unit ? ` (${unit})` : ''}`;
    };
    const nodeHeaderPrefix = (node) => `${areaId ? `${node.sectionName} / ` : ''}${node.name}`;
    const headers = ['Date', 'Time (Europe/Vilnius)', ...nodeSeries.flatMap((node) => [
      ...node.metrics.map((metric) => `${nodeHeaderPrefix(node)} - ${metricHeader(metric)}`),
      `${nodeHeaderPrefix(node)} - Reporting mode`,
      `${nodeHeaderPrefix(node)} - Expected interval (s)`
    ])];
    const lines = [headers.map(csvEscape).join(';')];

    for (const [bucketTime, nodeRows] of [...buckets.entries()].sort((left, right) => left[0] - right[0])) {
      const { date, time } = formatExportDateTime(bucketTime);
      const values = nodeSeries.flatMap((node) => {
        const row = nodeRows.get(node.key);
        const metricValues = node.metrics.map((metric) => {
          if (!row || !rowReportsExportMetric(row, metric)) return '';
          return formatExportValue(getExportMetricValue(row, metric));
        });
        const expectedInterval = row?.raw_object?.expected_uplink_interval_s;
        return [...metricValues, row?.profile || '', normalizeTelemetryNumber(expectedInterval) ?? ''];
      });
      lines.push([date, time, ...values].map(csvEscape).join(';'));
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    // Windows Excel otherwise derives the separator from the OS locale and
    // can mistake Lithuanian decimal commas for column separators.
    res.send(`\ufeffsep=;\r\n${lines.join('\r\n')}\r\n`);
  } catch (e) {
    console.error('[api] /exports/measurements.csv:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});


function nodePointContext(configsByPort = {}) {
  const config = configsByPort.sht45 || configsByPort.internal || null;
  const scope = config?.spatial_scope;
  const targetName = String(config?.target_name || '').trim();
  return scope === 'point' && targetName ? config : null;
}

function hasUsableMeasurementContext(config) {
  if (!config) return false;
  if (config.spatial_scope === 'representative') return true;
  return config.spatial_scope === 'point' && Boolean(String(config.target_name || '').trim());
}

function publicSensorContext(config, defaults, inheritedContext = null) {
  // A Node's named point is its canonical physical location. Connected sensors
  // inherit it so stale per-port targets cannot contradict the Node assignment.
  const effectiveContext = inheritedContext || (hasUsableMeasurementContext(config) ? config : null);
  return {
    medium: config?.medium || defaults.medium,
    targetType: effectiveContext?.target_type || defaults.targetType,
    targetName: effectiveContext?.target_name || '',
    spatialScope: effectiveContext?.spatial_scope || defaults.spatialScope,
    depthCm: config?.depth_cm ?? null,
    heightCm: config?.height_cm ?? null,
    heightRecordedAt: config?.height_recorded_at ?? null,
    useForSectionScore: config?.use_for_section_score ?? defaults.useForSectionScore,
    allowSpatialInterpolation: config?.allow_spatial_interpolation ?? defaults.allowSpatialInterpolation,
    inheritedFromNode: effectiveContext === inheritedContext && Boolean(inheritedContext)
  };
}

function isProbeSensorPort(port) {
  return port === 'ds18b20' || port?.endsWith('_probe');
}

function buildDetectedNodeSensors(measurement, configsByPort = {}) {
  const configuredSht45 = configsByPort.sht45 || configsByPort.internal || {};
  const configuredScd4x = configsByPort.scd4x || configsByPort.i2c || null;
  const configuredBh1750 = configsByPort.bh1750 || null;
  const configuredDs18b20 = configsByPort.ds18b20 || configsByPort.onewire || null;
  const inheritedContext = nodePointContext(configsByPort);
  const hasSht45 = measurementReportsMetric(measurement, 'airTemp')
    || measurementReportsMetric(measurement, 'humidity');
  const hasScd41 = measurementReportsMetric(measurement, 'co2');
  const hasBh1750 = measurementReportsMetric(measurement, 'lux');
  const hasDs18b20 = measurementReportsMetric(measurement, 'soilTemp');

  const auxiliaryDefinitions = [
    ['leaf_temperature_probe', 'Leaf temperature sensor', ['leafTemp']],
    ['soil_moisture_probe', 'Soil moisture sensor', ['soilMoisture']],
    ['soil_ec_probe', 'Substrate EC sensor', ['soilEc']],
    ['ec_probe', 'Nutrient EC sensor', ['ec']],
    ['ph_probe', 'Nutrient pH sensor', ['ph']],
    ['water_temperature_probe', 'Water temperature sensor', ['waterTemp']]
  ];

  return [
    {
      port: 'sht45',
      sensorModel: 'SHT45',
      detected: hasSht45,
      metrics: ['airTemp', 'humidity', 'vpd'],
      role: configuredSht45.role || 'air_climate',
      label: configuredSht45.label || 'Air climate',
      configurable: true,
      ...publicSensorContext(configuredSht45, {
        medium: 'air', targetType: 'section', spatialScope: 'representative',
        useForSectionScore: true, allowSpatialInterpolation: true
      })
    },
    {
      port: 'scd4x',
      sensorModel: 'SCD4x',
      detected: hasScd41,
      metrics: ['co2'],
      role: configuredScd4x?.role || 'air_co2',
      label: configuredScd4x?.label || 'CO₂ sensor',
      configurable: true,
      ...publicSensorContext(configuredScd4x, {
        medium: 'air', targetType: 'section', spatialScope: 'representative',
        useForSectionScore: true, allowSpatialInterpolation: true
      }, inheritedContext)
    },
    {
      port: 'bh1750',
      sensorModel: 'BH1750',
      detected: hasBh1750,
      metrics: ['lux'],
      role: configuredBh1750?.role || 'light',
      label: configuredBh1750?.label || 'Light sensor',
      configurable: true,
      ...publicSensorContext(configuredBh1750, {
        medium: 'air', targetType: 'section', spatialScope: 'representative',
        useForSectionScore: true, allowSpatialInterpolation: true
      }, inheritedContext)
    },
    {
      port: 'ds18b20',
      sensorModel: 'DS18B20',
      detected: hasDs18b20,
      metrics: hasDs18b20 ? ['temperature'] : [],
      role: configuredDs18b20?.role || 'unassigned_temperature',
      label: configuredDs18b20?.label || 'Temperature probe',
      configurable: true,
      ...publicSensorContext(configuredDs18b20, {
        medium: 'substrate', targetType: '', spatialScope: 'unconfigured',
        useForSectionScore: false, allowSpatialInterpolation: false
      }, inheritedContext)
    },
    ...auxiliaryDefinitions.map(([port, label, metrics]) => ({
      port, sensorModel: null, detected: metrics.some((metric) => measurementReportsMetric(measurement, metric)),
      metrics, role: configsByPort[port]?.role || null, label: configsByPort[port]?.label || label, configurable: true,
      ...publicSensorContext(configsByPort[port], {
        medium: port === 'leaf_temperature_probe' ? 'plant' : port.startsWith('soil_') ? 'substrate' : 'water',
        targetType: '', spatialScope: 'unconfigured', useForSectionScore: false, allowSpatialInterpolation: false
      }, inheritedContext)
    }))
  ];
}

async function getNodeSensorPayload(devEui, organizationId) {
  const { rows: nodeRows } = await query(
    `SELECT dev_eui, name, organization_id, area_id, section_id, last_received_at, source
     FROM nodes
     WHERE lower(dev_eui)=$1 AND organization_id=$2 AND archived_at IS NULL`,
    [devEui, organizationId]
  );
  const node = nodeRows[0];
  if (!node) return null;

  const { rows: configRows } = await query(
    `SELECT port, role, label, is_enabled, medium, target_type, target_name,
            spatial_scope, depth_cm, height_cm, height_recorded_at,
            use_for_section_score, allow_spatial_interpolation
     FROM node_sensor_configs
     WHERE lower(node_dev_eui)=$1 AND organization_id=$2`,
    [devEui, organizationId]
  );
  const configsByPort = Object.fromEntries(configRows.map((row) => [row.port, row]));
  const measurement = await latestForNode(devEui);

  return {
    node: {
      devEui: node.dev_eui,
      name: node.name || node.dev_eui,
      areaId: node.area_id,
      sectionId: node.section_id,
      source: node.source,
      simulated: node.source === 'simulated'
    },
    lastReceivedAt: node.last_received_at || measurement?.time || null,
    sensors: buildDetectedNodeSensors(measurement, configsByPort)
  };
}

const SENSOR_SCORE_COLUMNS = Object.freeze({
  sht45: ['temperature', 'humidity'], scd4x: ['co2'], bh1750: ['lux'], ds18b20: ['soil_temperature'],
  leaf_temperature_probe: ['leaf_temperature'], soil_moisture_probe: ['soil_moisture'],
  soil_ec_probe: ['soil_ec'], ec_probe: ['ec'], ph_probe: ['ph'], water_temperature_probe: ['water_temperature']
});

const METRIC_SENSOR_CHANNEL = Object.freeze({
  airTemp: 'sht45', humidity: 'sht45', vpd: 'sht45', co2: 'scd4x', lux: 'bh1750',
  soilTemp: 'ds18b20', leafTemp: 'leaf_temperature_probe', soilMoisture: 'soil_moisture_probe',
  soilEc: 'soil_ec_probe', ec: 'ec_probe', ph: 'ph_probe', waterTemp: 'water_temperature_probe'
});

function publicMeasurementContextForMetric(configs, metric) {
  const port = METRIC_SENSOR_CHANNEL[metric];
  const config = port ? configs?.get(port)
    || (port === 'sht45' ? configs?.get('internal') : null)
    || (port === 'scd4x' ? configs?.get('i2c') : null)
    || (port === 'ds18b20' ? configs?.get('onewire') : null) : null;
  const nodeContext = configs?.get('sht45') || configs?.get('internal') || null;
  const inheritedContext = port !== 'sht45'
    && nodeContext?.spatial_scope === 'point'
    && String(nodeContext?.target_name || '').trim()
    ? nodeContext
    : null;
  const effectiveContext = inheritedContext || (hasUsableMeasurementContext(config) ? config : null);
  const pointDefault = isProbeSensorPort(port);
  const configured = Boolean(effectiveContext);
  return {
    channel: port || null,
    medium: config?.medium || (port?.startsWith('soil_') || port === 'ds18b20' ? 'substrate' : 'air'),
    targetType: effectiveContext?.target_type || (pointDefault ? null : 'section'),
    targetName: effectiveContext?.target_name || null,
    spatialScope: effectiveContext?.spatial_scope || (pointDefault ? 'unconfigured' : 'representative'),
    depthCm: config?.depth_cm ?? null,
    heightCm: config?.height_cm ?? null,
    useForSectionScore: effectiveContext?.use_for_section_score === true,
    allowSpatialInterpolation: effectiveContext?.allow_spatial_interpolation === true,
    configured,
    inheritedFromNode: effectiveContext === inheritedContext && Boolean(inheritedContext)
  };
}

function sensorConfigsByNode(rows = []) {
  const byNode = new Map();
  rows.forEach((row) => {
    const devEui = normalizeDevEui(row.node_dev_eui);
    if (!byNode.has(devEui)) byNode.set(devEui, new Map());
    byNode.get(devEui).set(row.port, row);
  });
  return byNode;
}

function measurementForSectionEvaluation(measurement, configs) {
  if (!measurement) return measurement;
  const filtered = { ...measurement };
  Object.entries(SENSOR_SCORE_COLUMNS).forEach(([port, columns]) => {
    if (!isProbeSensorPort(port) || configs?.has(port)) return;
    columns.forEach((column) => { filtered[column] = null; });
  });
  if (!configs?.has('ds18b20') && configs?.has('onewire')) {
    filtered.soil_temperature = measurement.soil_temperature;
  }
  if (!configs?.size) return filtered;
  configs.forEach((config, port) => {
    if (config.use_for_section_score !== false) return;
    (SENSOR_SCORE_COLUMNS[port] || []).forEach((column) => { filtered[column] = null; });
  });
  return filtered;
}


app.get('/nodes', requireAuth, async (req, res) => {
  try {
    const params = [getOrganizationId(req)];
    const where = ['n.organization_id=$1', 'n.archived_at IS NULL'];

    const areaId = String(req.query.areaId || '').trim();
    const sectionId = String(req.query.sectionId || '').trim();

    if (areaId) {
      params.push(areaId);
      where.push(`n.area_id=$${params.length}`);
    }
    if (sectionId) {
      params.push(sectionId);
      where.push(`n.section_id=$${params.length}`);
    }

    const { rows } = await query(
      `SELECT
         n.dev_eui, n.name, n.node_type, n.organization_id, n.area_id, n.section_id,
         a.name AS area_name, CASE WHEN s.is_area_default THEN NULL ELSE s.name END AS section_name, s.is_area_default,
         n.created_at, n.last_seen, n.last_received_at,
         n.last_battery_mv, n.last_battery_percent, n.last_firmware_version,
         n.last_profile, n.last_uplink_interval_sec, n.last_rssi, n.last_snr, n.last_spreading_factor,
         n.last_sensor_presence, n.last_error_flags, n.last_error_counters,
         n.last_gateway_ids, n.source, n.installation_height_cm, n.installation_height_recorded_at,
         COALESCE((
           SELECT NULLIF(TRIM(nsc.target_name), '')
           FROM node_sensor_configs nsc
           WHERE nsc.node_dev_eui=n.dev_eui
             AND nsc.organization_id=n.organization_id
             AND nsc.port IN ('sht45', 'internal')
             AND nsc.spatial_scope='point'
           ORDER BY CASE WHEN nsc.port='sht45' THEN 0 ELSE 1 END
           LIMIT 1
         ), '') AS target_name,
         COALESCE((
           SELECT jsonb_agg(
             jsonb_build_object(
               'gatewayId', received.gateway_id,
               'name', g.display_name,
               'serialNumber', g.serial_number,
               'lastSeenAt', g.last_seen_at
             )
             ORDER BY COALESCE(g.display_name, received.gateway_id), received.gateway_id
           )
           FROM unnest(n.last_gateway_ids) AS received(gateway_id)
           LEFT JOIN gateways g
             ON g.gateway_id=received.gateway_id
            AND (g.organization_id=n.organization_id OR g.organization_id IS NULL)
         ), '[]'::jsonb) AS receiving_gateways
       FROM nodes n
       LEFT JOIN areas a ON a.id=n.area_id AND a.organization_id=n.organization_id
       LEFT JOIN sections s ON s.id=n.section_id AND s.organization_id=n.organization_id
       WHERE ${where.join(' AND ')}
       ORDER BY COALESCE(a.created_at, n.created_at) ASC, COALESCE(s.created_at, n.created_at) ASC, n.created_at ASC`,
      params
    );

    res.json({
      nodes: rows.map((row) => {
        const devEui = normalizeDevEui(row.dev_eui);
        const lastSeen = row.last_received_at || row.last_seen || null;
        const support = buildNodeSupport(row);
        const measuredStatus = statusFromMeasurementTime(lastSeen, Date.now(), support.expectedIntervalSec);
        const transportStatus = measuredStatus;
        const gatewayStatus = measuredStatus === 'live' && row.last_gateway_ids?.length ? 'online' : support.gatewayStatus;
        return {
          id: row.name || devEui,
          devEui,
          name: row.name || devEui,
          nodeType: row.node_type,
          organizationId: row.organization_id,
          areaId: row.area_id,
          areaName: row.area_name || null,
          sectionId: row.section_id,
          sectionName: row.section_name || null,
          isAreaDefault:!!row.is_area_default,
          targetName: row.target_name || null,
          installationHeightCm: row.installation_height_cm ?? null,
          installationHeightRecordedAt: row.installation_height_recorded_at ?? null,
          active: transportStatus !== 'offline',
          transportStatus,
          gatewayStatus,
          lastGatewayIds: row.last_gateway_ids || [],
          receivingGateways: row.receiving_gateways || [],
          support,
          expectedUplinkIntervalSec: support.expectedIntervalSec,
          lastSeen,
          createdAt: row.created_at,
          level: row.last_battery_percent ?? null,
          batteryMv: row.last_battery_mv ?? null,
          firmwareVersion: row.last_firmware_version || null,
          profile: row.last_profile || null,
          rssi: row.last_rssi ?? null,
          snr: row.last_snr ?? null,
          spreadingFactor: row.last_spreading_factor ?? null,
          sensorPresence: row.last_sensor_presence || null,
          errorFlags: row.last_error_flags || null,
          errorCounters: row.last_error_counters || null,
          source: row.source,
          simulated: row.source === 'simulated',
          health: buildNodeHealth({
            transportStatus,
            gatewayStatus,
            errorFlags: row.last_error_flags,
            errorCounters: row.last_error_counters
          })
        };
      })
    });
  } catch (e) {
    console.error('[api] /nodes:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.get('/nodes/:devEui/sensors', requireAuth, async (req, res) => {
  const devEui = normalizeDevEui(req.params.devEui);
  if (!/^[0-9a-f]{16}$/.test(devEui)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'DevEUI must be 16 hexadecimal characters' } });
  }

  try {
    const payload = await getNodeSensorPayload(devEui, getOrganizationId(req));
    if (!payload) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Node not found' } });
    res.json(payload);
  } catch (e) {
    console.error('[api] GET /nodes/:devEui/sensors:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.patch('/nodes/:devEui/sensors/:port/height', requireAuth, requireRole('owner', 'admin', 'technician'), async (req, res) => {
  const devEui=normalizeDevEui(req.params.devEui),port=String(req.params.port || '');
  const heightCm=req.body?.heightCm;
  if(!/^[0-9a-f]{16}$/.test(devEui) || (heightCm!==null && (typeof heightCm!=='number' || !Number.isFinite(heightCm) || heightCm<0 || heightCm>10000))) {
    return res.status(400).json({error:{code:'VALIDATION_ERROR',message:'Provide a sensor height in centimetres, or null when unknown'}});
  }
  try {
    const organizationId=getOrganizationId(req);
    const payload=await getNodeSensorPayload(devEui,organizationId);
    if(!payload)return res.status(404).json({error:{code:'NOT_FOUND',message:'Node not found'}});
    const sensor=payload.sensors.find(s=>s.port===port);
    if(!sensor)return res.status(400).json({error:{code:'VALIDATION_ERROR',message:'Unknown sensor channel'}});
    await saveSensorHeight({query},organizationId,devEui,sensor,heightCm);
    res.json(await getNodeSensorPayload(devEui,organizationId));
  } catch(e) {
    console.error('[api] sensor height:',e.message);
    res.status(500).json({error:{code:'DB_ERROR',message:'Sensor height could not be saved'}});
  }
});

app.patch('/nodes/:devEui/sensors/:port', requireAuth, requireRole('owner', 'admin', 'technician'), async (req, res) => {
  const devEui = normalizeDevEui(req.params.devEui);
  const port = String(req.params.port || '').trim();
  const role = String(req.body?.role || '').trim();
  const label = String(req.body?.label || '').trim();
  const medium = String(req.body?.medium || '').trim();
  const targetType = String(req.body?.targetType || '').trim();
  const targetName = String(req.body?.targetName || '').trim();
  const spatialScope = String(req.body?.spatialScope || '').trim();
  const depthCm = req.body?.depthCm === null || req.body?.depthCm === '' || req.body?.depthCm === undefined
    ? null : Number(req.body.depthCm);
  const heightCm = req.body?.heightCm === null || req.body?.heightCm === '' || req.body?.heightCm === undefined
    ? null : Number(req.body.heightCm);
  const useForSectionScore = req.body?.useForSectionScore;
  const allowSpatialInterpolation = req.body?.allowSpatialInterpolation;

  if (!/^[0-9a-f]{16}$/.test(devEui)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'DevEUI must be 16 hexadecimal characters' } });
  }
  if (!/^[a-z0-9][a-z0-9:_-]{0,63}$/.test(port)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Unsupported sensor channel' } });
  }

  const roles = new Set([
    'unassigned_temperature',
    'substrate_temperature',
    'water_temperature',
    'pipe_temperature',
    'custom_temperature'
  ]);
  if (port === 'ds18b20' && !roles.has(role)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid temperature probe purpose' } });
  }
  if (label.length > 80) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Sensor label must be 80 characters or fewer' } });
  }
  if (!new Set(['air', 'substrate', 'water', 'plant', 'equipment', 'custom']).has(medium)
      || !new Set(['section', 'pot', 'bed', 'incubator', 'reservoir', 'pipe', 'equipment', 'custom']).has(targetType)
      || !new Set(['point', 'representative']).has(spatialScope)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid measurement context' } });
  }
  if (targetName.length > 120 || (targetType !== 'section' && !targetName)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Name the measured pot, bed, incubator, reservoir, pipe or equipment' } });
  }
  if ((depthCm !== null && (!Number.isFinite(depthCm) || depthCm < 0 || depthCm > 10000))
      || (heightCm !== null && (!Number.isFinite(heightCm) || heightCm < 0 || heightCm > 10000))) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Sensor depth or height is invalid' } });
  }
  if (typeof useForSectionScore !== 'boolean' || typeof allowSpatialInterpolation !== 'boolean') {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Score and heatmap permissions must be explicit' } });
  }
  const pointAirClimateIncluded = ['sht45', 'internal'].includes(port)
    && useForSectionScore === true
    && allowSpatialInterpolation === true;
  if (spatialScope === 'point' && (useForSectionScore || allowSpatialInterpolation) && !pointAirClimateIncluded) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'A point-only measurement cannot represent a Section score or continuous heatmap' } });
  }

  try {
    const payload = await getNodeSensorPayload(devEui, getOrganizationId(req));
    if (!payload) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Node not found' } });

    await query(
      `INSERT INTO node_sensor_configs (
         node_dev_eui, organization_id, port, role, label, is_enabled,
         medium, target_type, target_name, spatial_scope, depth_cm, height_cm,
         use_for_section_score, allow_spatial_interpolation, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, true, $6, $7, $8, $9, $10, $11, $12, $13, now(), now())
       ON CONFLICT (node_dev_eui, port)
       DO UPDATE SET role=EXCLUDED.role, label=EXCLUDED.label,
         medium=EXCLUDED.medium, target_type=EXCLUDED.target_type,
         target_name=EXCLUDED.target_name, spatial_scope=EXCLUDED.spatial_scope,
         depth_cm=EXCLUDED.depth_cm,
         height_recorded_at=CASE WHEN node_sensor_configs.height_cm IS DISTINCT FROM EXCLUDED.height_cm THEN now() ELSE node_sensor_configs.height_recorded_at END,
         height_cm=EXCLUDED.height_cm,
         use_for_section_score=EXCLUDED.use_for_section_score,
         allow_spatial_interpolation=EXCLUDED.allow_spatial_interpolation,
         updated_at=now()`,
      [devEui, getOrganizationId(req), port, role || null, label || 'Sensor', medium, targetType,
        targetName || null, spatialScope, depthCm, heightCm, useForSectionScore, allowSpatialInterpolation]
    );

    const updated = await getNodeSensorPayload(devEui, getOrganizationId(req));
    res.json(updated);
  } catch (e) {
    console.error('[api] PATCH /nodes/:devEui/sensors/:port:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.post('/nodes/register', requireAuth, requireRole('owner', 'admin', 'technician'), async (req, res) => {
  if (process.env.ENABLE_LEGACY_NODE_REGISTRATION !== 'true') {
    return res.status(410).json({ error: {
      code: 'LEGACY_REGISTRATION_DISABLED',
      message: 'Use the factory-prepared node claim flow.'
    } });
  }
  const devEui = normalizeDevEui(req.body?.devEui);
  const name = String(req.body?.name || devEui).trim();

  if (!/^[0-9a-f]{16}$/.test(devEui)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'DevEUI must be 16 hexadecimal characters' } });
  }

  let createdChirpStackDevice = false;
  try {
    const organizationId = getOrganizationId(req);
    const section = await resolveNodeAssignment({query},organizationId,req.body);
    if (!section) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown sectionId' } });

    const { rows: existingRows } = await query(
      `SELECT organization_id FROM nodes WHERE lower(dev_eui)=lower($1) LIMIT 1`,
      [devEui]
    );
    if (existingRows[0] && existingRows[0].organization_id !== organizationId) {
      return res.status(409).json({ error: {
        code: 'DEVICE_ALREADY_ASSIGNED',
        message: 'This DevEUI is already assigned to another organization.'
      } });
    }

    const chirpStackResult = await createChirpStackDevice({ devEui, name: name || devEui });
    createdChirpStackDevice = chirpStackResult.created;
    await ensureChirpStackDeviceKeys(devEui);

    const { rows } = await query(
      `INSERT INTO nodes (dev_eui, organization_id, area_id, section_id, name, node_type)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (dev_eui)
       DO UPDATE SET area_id=EXCLUDED.area_id, section_id=EXCLUDED.section_id, name=EXCLUDED.name, archived_at=NULL
       WHERE nodes.organization_id=EXCLUDED.organization_id
       RETURNING dev_eui, organization_id, area_id, section_id, name, node_type, created_at, last_seen`,
      [devEui, organizationId, section.area_id, section.id, name || devEui, 'air']
    );

    if (!rows[0]) {
      if (createdChirpStackDevice) await deleteChirpStackDevice(devEui).catch(() => {});
      return res.status(409).json({ error: { code: 'DEVICE_ALREADY_ASSIGNED', message: 'This DevEUI is already assigned to another organization.' } });
    }

    res.status(201).json({
      node: {
        id: rows[0].name || rows[0].dev_eui,
        devEui: rows[0].dev_eui,
        name: rows[0].name,
        nodeType: rows[0].node_type,
        areaId: rows[0].area_id,
        sectionId: rows[0].section_id,
        createdAt: rows[0].created_at,
        lastSeen: rows[0].last_seen
      }
    });
  } catch (e) {
    if (createdChirpStackDevice) await deleteChirpStackDevice(devEui).catch(() => {});
    console.error('[api] /nodes/register:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.post('/nodes/claim', requireAuth, requireRole('owner', 'admin', 'technician'), async (req, res) => {
  const devEui = normalizeDevEui(req.body?.devEui);
  if (!/^[0-9a-f]{16}$/.test(devEui)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'DevEUI must be 16 hexadecimal characters' } });
  }

  let client;
  try {
    const organizationId = getOrganizationId(req);
    const section = await resolveNodeAssignment({query},organizationId,req.body);
    if (!section) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown sectionId' } });

    client = await pool.connect();
    await client.query('BEGIN');
    // Share the ingest stream lock so no factory packet can land between cleanup and assignment.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [devEui]);
    const { rows: availableRows } = await client.query(
      `SELECT dev_eui, source
       FROM nodes
       WHERE dev_eui=$1
         AND organization_id IS NULL
         AND factory_status='unassigned'
         AND factory_serial IS NOT NULL
       FOR UPDATE`,
      [devEui]
    );
    if (!availableRows[0]) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: {
        code: 'NODE_NOT_AVAILABLE',
        message: 'Node was not factory-prepared or is already assigned.'
      } });
    }

    const deletedMeasurements = await client.query(
      'DELETE FROM measurements WHERE dev_eui=$1',
      [devEui]
    );
    const deletedRollups = await client.query(
      'DELETE FROM measurement_rollups WHERE dev_eui=$1',
      [devEui]
    );
    const { rows } = await client.query(
      `UPDATE nodes SET
         organization_id=$2,
         area_id=$3,
         section_id=$4,
         factory_status='assigned',
         installation_height_cm=NULL,
         installation_height_recorded_at=NULL,
         archived_at=NULL,
         firmware_build=NULL,
         last_seen=NULL,
         last_received_at=NULL,
         last_battery_mv=NULL,
         last_battery_percent=NULL,
         last_firmware_version=NULL,
         last_profile=NULL,
         last_rssi=NULL,
         last_snr=NULL,
         last_spreading_factor=NULL,
         last_sensor_presence=NULL,
         last_error_flags=NULL,
         last_error_counters=NULL
       WHERE dev_eui=$1
       RETURNING dev_eui, name, node_type, area_id, section_id, factory_serial, source, created_at, last_seen`,
      [devEui, organizationId, section.area_id, section.id]
    );
    await client.query('COMMIT');
    res.json({
      clearedMeasurements: deletedMeasurements.rowCount || 0,
      clearedMeasurementRollups: deletedRollups.rowCount || 0,
      node: {
        id: rows[0].name,
        devEui: rows[0].dev_eui,
        name: rows[0].name,
        serialNumber: rows[0].factory_serial,
        source: rows[0].source,
        simulated: rows[0].source === 'simulated',
        nodeType: rows[0].node_type,
        areaId: rows[0].area_id,
        sectionId: rows[0].section_id,
        createdAt: rows[0].created_at,
        lastSeen: rows[0].last_seen
      }
    });
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => {});
    console.error('[api] /nodes/claim:', error.message);
    sendInternalError(res, 'NODE_CLAIM_FAILED');
  } finally {
    client?.release();
  }
});

app.patch('/nodes/:devEui', requireAuth, requireRole('owner', 'admin', 'technician'), async (req, res) => {
  const devEui = normalizeDevEui(req.params.devEui);
  const nextDevEui = normalizeDevEui(req.body?.devEui || devEui);
  const name = String(req.body?.name || '').trim();
  const sectionId = String(req.body?.sectionId || '').trim();
  const organizationId = getOrganizationId(req);
  const identityChanged = nextDevEui !== devEui;
  const assignmentProvided=Object.hasOwn(req.body || {},'areaId') || Object.hasOwn(req.body || {},'sectionId');
  if(assignmentProvided && ['areaId','sectionId'].some(key=>req.body[key]!=null && typeof req.body[key]!=='string'))return res.status(400).json({error:{code:'VALIDATION_ERROR',message:'Area and growing group must be identifiers or null'}});
  if(assignmentProvided && !sectionId && !req.body.areaId && req.body.areaId!==null)return res.status(400).json({error:{code:'VALIDATION_ERROR',message:'Choose an Area, or explicitly use areaId: null to unassign'}});
  const heightProvided = Object.hasOwn(req.body || {}, 'installationHeightCm');
  const heightCm = req.body?.installationHeightCm;
  if (heightProvided && heightCm !== null && (typeof heightCm !== 'number' || !Number.isFinite(heightCm) || heightCm < 0 || heightCm > 10000)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Node height must be between 0 and 10000 cm, or null when unknown' } });
  }

  if (!/^[0-9a-f]{16}$/.test(devEui) || !/^[0-9a-f]{16}$/.test(nextDevEui)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'DevEUI must be 16 hexadecimal characters' } });
  }
  if (!name && !assignmentProvided && !identityChanged && !heightProvided) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Nothing to update' } });
  }
  if (identityChanged) {
    return res.status(400).json({ error: {
      code: 'DEVICE_IDENTITY_IMMUTABLE',
      message: 'A node DevEUI is assigned during factory preparation and cannot be changed.'
    } });
  }

  try {
    const { rows: currentRows } = await query(
      `SELECT dev_eui FROM nodes WHERE lower(dev_eui)=$1 AND organization_id=$2 AND archived_at IS NULL`,
      [devEui, organizationId]
    );
    if (!currentRows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Node not found' } });
    let section = null;
    if (assignmentProvided && (sectionId || req.body.areaId)) {
      section=await resolveNodeAssignment({query},organizationId,req.body);
      if(!section)return res.status(404).json({error:{code:'NOT_FOUND',message:'Area or growing group not found'}});
    }

    const { rows } = await query(
      `UPDATE nodes
       SET name=COALESCE(NULLIF($1, ''), name),
           section_id=CASE WHEN $8::boolean THEN $2::text ELSE section_id END,
           area_id=CASE WHEN $8::boolean THEN $3::text ELSE area_id END,
           installation_height_cm=CASE WHEN $6::boolean THEN $7::real ELSE installation_height_cm END,
           installation_height_recorded_at=CASE WHEN $6::boolean THEN now() ELSE installation_height_recorded_at END
       WHERE lower(dev_eui)=$4 AND organization_id=$5 AND archived_at IS NULL
       RETURNING dev_eui, name, node_type, area_id, section_id, source, created_at, last_seen, installation_height_cm, installation_height_recorded_at`,
      [name, section?.id || null, section?.area_id || null, devEui, organizationId, heightProvided, heightCm ?? null, assignmentProvided]
    );

    if (!rows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Node not found' } });
    res.json({ node: {
      devEui: rows[0].dev_eui,
      name: rows[0].name,
      nodeType: rows[0].node_type,
      areaId: rows[0].area_id,
      sectionId: rows[0].section_id,
      createdAt: rows[0].created_at,
      lastSeen: rows[0].last_seen,
      source: rows[0].source,
      installationHeightCm: rows[0].installation_height_cm ?? null,
      installationHeightRecordedAt: rows[0].installation_height_recorded_at ?? null,
      simulated: rows[0].source === 'simulated',
    } });
  } catch (e) {
    console.error('[api] PATCH /nodes/:devEui:', e.message);
    if (e.code === '23505') {
      return res.status(409).json({ error: { code: 'DEVICE_ALREADY_ASSIGNED', message: 'This DevEUI is already assigned to a node.' } });
    }
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  }
});

app.delete('/nodes/:devEui', requireAuth, requireRole('owner', 'admin', 'technician'), async (req, res) => {
  const devEui = normalizeDevEui(req.params.devEui);
  const historyPolicy = String(req.query.history || 'keep').trim().toLowerCase();

  if (!/^[0-9a-f]{16}$/.test(devEui)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'DevEUI must be 16 hexadecimal characters' } });
  }
  if (!['keep', 'delete'].includes(historyPolicy)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'history must be either keep or delete' } });
  }

  let client;
  try {
    client = await pool.connect();
    const organizationId = getOrganizationId(req);
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [devEui]);
    const { rows: ownedRows } = await client.query(
      `SELECT dev_eui, name, node_type, source, factory_serial, created_at, last_seen
       FROM nodes
       WHERE lower(dev_eui)=$1 AND organization_id=$2 AND archived_at IS NULL
       FOR UPDATE`,
      [devEui, organizationId]
    );
    if (!ownedRows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Node not found' } });
    }

    const { rows: historyRows } = await client.query(
      `SELECT COUNT(*)::int AS count FROM measurements WHERE lower(dev_eui)=$1`,
      [devEui]
    );
    const measurementCount = Number(historyRows[0]?.count || 0);
    let measurementsDeleted = 0;
    const simulated = ownedRows[0].source === 'simulated';

    if (simulated || historyPolicy === 'delete') {
      const measurementResult = await client.query(
        `DELETE FROM measurements WHERE lower(dev_eui)=$1`,
        [devEui]
      );
      measurementsDeleted = measurementResult.rowCount;
      await client.query(
        `DELETE FROM measurement_rollups WHERE lower(dev_eui)=$1`,
        [devEui]
      );
    }

    // Removing a Node from a customer workspace is an assignment change, not
    // hardware destruction. Keep the physical device and its OTAA keys in
    // ChirpStack so an accidental removal can be recovered by claiming the
    // same factory-prepared DevEUI again.
    await client.query(
      `DELETE FROM node_sensor_configs
       WHERE lower(node_dev_eui)=$1 AND organization_id=$2`,
      [devEui, organizationId]
    );
    await client.query(
      `UPDATE nodes SET
         organization_id=NULL,
         area_id=NULL,
         section_id=NULL,
         name=COALESCE(factory_serial, name, dev_eui),
         factory_status='unassigned',
         installation_height_cm=NULL,
         installation_height_recorded_at=NULL,
         archived_at=NULL
       WHERE lower(dev_eui)=$1 AND organization_id=$2`,
      [devEui, organizationId]
    );

    await client.query('COMMIT');

    const node = ownedRows[0];
    res.json({
      deleted: true,
      removedFromWorkspace: true,
      returnedToInventory: true,
      historyPolicy,
      measurementsRetained: !simulated && historyPolicy === 'keep' ? measurementCount : 0,
      measurementsDeleted,
      chirpStackRetained: !simulated,
      node: {
        devEui: node.dev_eui,
        name: node.name,
        nodeType: node.node_type,
        source: node.source,
        serialNumber: node.factory_serial,
        createdAt: node.created_at,
        lastSeen: node.last_seen,
      },
    });
  } catch (e) {
    await client?.query('ROLLBACK').catch(() => {});
    console.error('[api] DELETE /nodes/:devEui:', e.message);
    res.status(500).json({ error: { code: 'DB_ERROR', message: e.message } });
  } finally {
    client?.release();
  }
});

app.get('/health', async (req, res) => {
  try { await query('SELECT 1'); res.json({ status: 'ok' }); } catch { res.status(503).json({ status: 'degraded' }); }
});

app.use((req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Endpoint not found' } });
});

app.use((err, req, res, next) => {
  console.error('[api] unhandled:', err?.message || err);
  if (res.headersSent) return next(err);
  const safeError = publicError(err);
  res.status(safeError.status).json({
    error: {
      code: safeError.code,
      message: safeError.message
    }
  });
});

await runMigrations();
const server = app.listen(PORT, HOST, () => console.log(`[api] klausomasi :${PORT} (auth aktyvus)`));
const stopMeasurementRetention = startMeasurementRetention(pool);
const stopAlertNotificationMonitor = startAlertNotificationMonitor();
const stopDiagnosticMonitor = startDiagnosticMonitor({ evaluateRisks: organizationId => evaluateCurrentCropRisks(organizationId, '', true) });
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[api] ${signal}: shutting down`);
  stopMeasurementRetention();
  stopAlertNotificationMonitor();
  await stopDiagnosticMonitor();
  server.closeIdleConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
}
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
