import { createHash, randomBytes, randomUUID } from 'crypto';
import { sendInvitationEmail } from './email.js';
import { pool, query } from './db.js';
import {
  createUserSession,
  findUserForLogin,
  getMemberships,
  hashSessionToken,
  hashUserPassword,
  normalizeEmail,
  requireRole,
  requireUserAuth,
  revokeUserSession,
  sessionCookieOptions,
  verifyUserPassword
} from './auth-users.js';
import { updateClerkSessionOrganization } from './clerk-auth.js';
import { createMemoryRateLimiter } from './rate-limit.js';
import { invitationState } from './invitation-state.js';

const INVITE_TTL_DAYS = 7;
const INVITABLE_ROLES = new Set(['admin', 'grower', 'technician', 'viewer']);
const registrationLimiter = createMemoryRateLimiter({
  limit: Number(process.env.AUTH_REGISTRATION_RATE_LIMIT || 5),
  windowMs: 60 * 60 * 1000
});
const invitationAcceptanceLimiter = createMemoryRateLimiter({
  limit: Number(process.env.AUTH_INVITE_RATE_LIMIT || 8),
  windowMs: 15 * 60 * 1000
});

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function newInvitationToken() {
  return randomBytes(32).toString('base64url');
}

function publicMembership(row) {
  return {
    id: row.id,
    email: row.email,
    name: row.display_name,
    role: row.role,
    joinedAt: row.created_at,
    online: Boolean(row.online),
    lastActiveAt: row.last_active_at || null
  };
}

function organizationId(req) {
  return req.user.organizationId;
}

function appUrl() {
  return String(process.env.APP_URL || process.env.APP_BASE_URL || 'https://neurocrop.lt').replace(/\/+$/, '');
}

function invitationResponse(row) {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    invitedBy: row.invited_by_name || null
  };
}

function invitationStateError(state) {
  const errors = {
    revoked: { status: 410, code: 'INVITATION_REVOKED', message: 'This invitation was cancelled by the organization administrator.' },
    expired: { status: 410, code: 'INVITATION_EXPIRED', message: 'This invitation has expired. Ask the organization administrator for a new invitation.' },
    accepted: { status: 409, code: 'INVITATION_ACCEPTED', message: 'This invitation has already been accepted.' },
    unavailable: { status: 410, code: 'INVITATION_UNAVAILABLE', message: 'This organization is no longer available.' },
    invalid: { status: 404, code: 'INVITATION_INVALID', message: 'This invitation link is not valid.' }
  };
  return errors[state] || errors.invalid;
}

export function registerTeamRoutes(app) {
  app.post('/auth/register', async (req, res, next) => {
    try {
      const registrationKey = String(req.ip || 'unknown');
      if (registrationLimiter.isLimited(registrationKey)) {
        return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many registration attempts. Try again later.' } });
      }
      registrationLimiter.record(registrationKey);
      const email = normalizeEmail(req.body?.email);
      const displayName = String(req.body?.name || '').trim().replace(/\s+/g, ' ');
      const password = String(req.body?.password || '');
      const organizationName = String(req.body?.organizationName || '').trim().replace(/\s+/g, ' ');

      if (!/^\S+@\S+\.\S+$/.test(email)) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'A valid email is required' } });
      }
      if (!displayName) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Your name is required' } });
      }
      if (!organizationName) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Organization name is required' } });
      }

      let passwordHash;
      try {
        passwordHash = hashUserPassword(password);
      } catch (error) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: error.message } });
      }

      const { rows: existingRows } = await query(
        `SELECT id FROM users WHERE lower(email)=lower($1) LIMIT 1`,
        [email]
      );
      if (existingRows[0]) {
        return res.status(409).json({ error: { code: 'ACCOUNT_EXISTS', message: 'An account with this email already exists' } });
      }

      const userId = randomUUID();
      const requestId = randomUUID();

      await query(
        `WITH new_user AS (
           INSERT INTO users (id, email, display_name, password_hash, is_active, created_at, updated_at)
           VALUES ($1, $2, $3, $4, true, now(), now())
           RETURNING id, email, display_name, created_at
         ), new_request AS (
           INSERT INTO organization_requests (id, user_id, organization_name, status, created_at, updated_at)
           VALUES ($5, $1, $6, 'pending', now(), now())
           RETURNING id
         )
         SELECT 1`,
        [userId, email, displayName, passwordHash, requestId, organizationName]
      );

      res.status(201).json({
        user: {
          id: userId,
          email,
          name: displayName,
          hasOrganization: false
        },
        organizationRequest: {
          id: requestId,
          organizationName,
          status: 'pending'
        },
        message: 'Account created. NeuroCrop will review the organization request before workspace access is enabled.'
      });
    } catch (error) {
      if (error?.code === '23505') {
        return res.status(409).json({ error: { code: 'ACCOUNT_EXISTS', message: 'An account with this email already exists' } });
      }
      next(error);
    }
  });
  app.get('/auth/organizations', requireUserAuth, async (req, res, next) => {
    try {
      const organizations = await getMemberships(req.user.id);
      res.json({
        organizations: organizations.map((item) => ({
          id: item.organization_id,
          name: item.organization_name,
          role: item.role
        }))
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/auth/switch-organization', requireUserAuth, async (req, res, next) => {
    let client;
    try {
      const nextOrganizationId = String(req.body?.organizationId || '').trim();
      const memberships = await getMemberships(req.user.id);
      const membership = memberships.find((item) => item.organization_id === nextOrganizationId);

      if (!membership) {
        return res.status(403).json({
          error: { code: 'FORBIDDEN', message: 'You are not a member of this organization' }
        });
      }

      if (req.authProvider === 'clerk') {
        await updateClerkSessionOrganization(
          req.clerkSessionId,
          req.user.id,
          membership.organization_id
        );
      } else {
        client = await pool.connect();
        await client.query('BEGIN');
        const execute = client.query.bind(client);
        await revokeUserSession(req.cookies?.neurocrop_session, execute);
        const session = await createUserSession(req.user.id, membership.organization_id, execute);
        await client.query('COMMIT');
        res.cookie('neurocrop_session', session.token, sessionCookieOptions());
      }

      res.json({
        user: {
          id: req.user.id,
          email: req.user.email,
          name: req.user.name,
          role: membership.role,
          organizationId: membership.organization_id,
          organizationName: membership.organization_name,
          organizationPlan: membership.subscription_plan,
          isPlatformAdmin: Boolean(req.user.isPlatformAdmin),
          isSuperAdmin: Boolean(req.user.isSuperAdmin)
        },
        organizations: memberships.map((item) => ({
          id: item.organization_id,
          name: item.organization_name,
          role: item.role
        }))
      });
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => {});
      next(error);
    } finally {
      client?.release();
    }
  });

  app.get('/team', requireUserAuth, async (req, res, next) => {
    try {
      const { rows } = await query(
        `SELECT u.id, u.email, u.display_name, m.role, m.created_at,
                presence.last_active_at,
                COALESCE(presence.last_active_at >= now() - interval '2 minutes', false) AS online
         FROM organization_memberships m
         JOIN users u ON u.id=m.user_id
         LEFT JOIN LATERAL (
           SELECT MAX(active_session.last_seen_at) AS last_active_at
           FROM (
             SELECT auth_session.last_seen_at
             FROM auth_sessions auth_session
             WHERE auth_session.user_id=u.id
               AND auth_session.organization_id=m.organization_id
               AND auth_session.revoked_at IS NULL
               AND auth_session.expires_at > now()
             UNION ALL
             SELECT context.last_seen_at
             FROM clerk_session_contexts context
             WHERE context.user_id=u.id
               AND context.organization_id=m.organization_id
           ) active_session
         ) presence ON true
         WHERE m.organization_id=$1
         ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
                  u.display_name ASC, u.email ASC`,
        [organizationId(req)]
      );
      res.json({ members: rows.map(publicMembership) });
    } catch (error) {
      next(error);
    }
  });

  app.post('/presence', requireUserAuth, async (req, res, next) => {
    try {
      if (req.authProvider === 'clerk') {
        await query(
          `UPDATE clerk_session_contexts
           SET last_seen_at=now()
           WHERE session_id=$1 AND user_id=$2 AND organization_id=$3`,
          [req.clerkSessionId, req.user.id, organizationId(req)]
        );
      } else {
        const token = String(req.cookies?.neurocrop_session || '');
        if (!token) {
          return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Login required' } });
        }
        await query(
          `UPDATE auth_sessions
           SET last_seen_at=now()
           WHERE token_hash=$1 AND user_id=$2 AND organization_id=$3
             AND revoked_at IS NULL AND expires_at > now()`,
          [hashSessionToken(token), req.user.id, organizationId(req)]
        );
      }
      res.sendStatus(204);
    } catch (error) {
      next(error);
    }
  });

  app.patch('/team/:userId/role', requireUserAuth, requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const role = String(req.body?.role || '').trim().toLowerCase();
      const assignableRoles = new Set(['admin', 'grower', 'technician', 'viewer']);
      if (!assignableRoles.has(role)) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid member role' } });
      }
      if (role === 'admin' && req.user.role !== 'owner') {
        return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Only an owner can assign administrators' } });
      }
      if (req.params.userId === req.user.id) {
        return res.status(409).json({ error: { code: 'SELF_ROLE_CHANGE', message: 'You cannot change your own role' } });
      }

      const { rows: currentRows } = await query(
        `SELECT role FROM organization_memberships WHERE organization_id=$1 AND user_id=$2 LIMIT 1`,
        [organizationId(req), req.params.userId]
      );
      if (!currentRows[0]) {
        return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Workspace member not found' } });
      }
      if (currentRows[0].role === 'owner') {
        return res.status(409).json({ error: { code: 'OWNER_PROTECTED', message: 'The workspace owner role cannot be changed here' } });
      }
      if (currentRows[0].role === 'admin' && req.user.role !== 'owner') {
        return res.status(403).json({ error: { code: 'ADMIN_PROTECTED', message: 'Only an owner can change an administrator role' } });
      }

      const { rows } = await query(
        `UPDATE organization_memberships SET role=$1 WHERE organization_id=$2 AND user_id=$3 RETURNING user_id, role`,
        [role, organizationId(req), req.params.userId]
      );
      res.json({ member: { id: rows[0].user_id, role: rows[0].role } });
    } catch (error) {
      next(error);
    }
  });

  app.delete('/team/:userId', requireUserAuth, requireRole('owner', 'admin'), async (req, res, next) => {
    const userId = String(req.params.userId || '').trim();
    if (!userId) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Member id is required' } });
    }
    if (userId === req.user.id) {
      return res.status(409).json({ error: { code: 'SELF_REMOVAL', message: 'You cannot remove yourself from the organization' } });
    }

    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');

      const { rows } = await client.query(
        `SELECT u.id, u.email, u.display_name, m.role
         FROM organization_memberships m
         JOIN users u ON u.id=m.user_id
         WHERE m.organization_id=$1 AND m.user_id=$2
         FOR UPDATE OF m`,
        [organizationId(req), userId]
      );
      const member = rows[0];
      if (!member) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Workspace member not found' } });
      }
      if (member.role === 'owner') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: { code: 'OWNER_PROTECTED', message: 'The workspace owner cannot be removed' } });
      }
      if (member.role === 'admin' && req.user.role !== 'owner') {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: { code: 'ADMIN_PROTECTED', message: 'Only an owner can remove an administrator' } });
      }

      await client.query(
        `DELETE FROM action_assignments WHERE organization_id=$1 AND assigned_to=$2`,
        [organizationId(req), userId]
      );
      await client.query(
        `UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at, now())
         WHERE organization_id=$1 AND user_id=$2 AND revoked_at IS NULL`,
        [organizationId(req), userId]
      );
      await client.query(
        `DELETE FROM clerk_session_contexts WHERE organization_id=$1 AND user_id=$2`,
        [organizationId(req), userId]
      );
      await client.query(
        `DELETE FROM organization_memberships WHERE organization_id=$1 AND user_id=$2`,
        [organizationId(req), userId]
      );
      await client.query('COMMIT');

      res.json({
        removed: true,
        member: { id: member.id, email: member.email, name: member.display_name, role: member.role }
      });
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => {});
      next(error);
    } finally {
      client?.release();
    }
  });

  app.patch('/organization', requireUserAuth, requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const name = String(req.body?.name || '').trim().replace(/\s+/g, ' ');
      if (name.length < 2 || name.length > 120) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Organization name must contain 2 to 120 characters' } });
      }
      const { rows } = await query(
        `UPDATE organizations SET name=$1 WHERE id=$2 RETURNING id, name`,
        [name, organizationId(req)]
      );
      res.json({ organization: rows[0] });
    } catch (error) {
      next(error);
    }
  });

  app.get('/invitations', requireUserAuth, requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const { rows } = await query(
        `SELECT i.id, i.email, i.role, i.expires_at, i.created_at,
                inviter.display_name AS invited_by_name
         FROM invitations i
         LEFT JOIN users inviter ON inviter.id=i.invited_by
         WHERE i.organization_id=$1
           AND i.accepted_at IS NULL
           AND i.revoked_at IS NULL
           AND i.expires_at > now()
         ORDER BY i.created_at DESC`,
        [organizationId(req)]
      );
      res.json({ invitations: rows.map(invitationResponse) });
    } catch (error) {
      next(error);
    }
  });

  app.post('/invitations', requireUserAuth, requireRole('owner', 'admin'), async (req, res, next) => {
    let client;
    try {
      const email = normalizeEmail(req.body?.email);
      const role = String(req.body?.role || 'grower').trim().toLowerCase();

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({
          error: { code: 'VALIDATION_ERROR', message: 'A valid email is required' }
        });
      }
      if (!INVITABLE_ROLES.has(role)) {
        return res.status(400).json({
          error: { code: 'VALIDATION_ERROR', message: 'Invalid invitation role' }
        });
      }
      if (role === 'admin' && req.user.role !== 'owner') {
        return res.status(403).json({
          error: { code: 'FORBIDDEN', message: 'Only an owner can invite an admin' }
        });
      }

      client = await pool.connect();
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
        [organizationId(req), email]
      );

      const { rows: memberRows } = await client.query(
        `SELECT 1
         FROM users u
         JOIN organization_memberships m ON m.user_id=u.id
         WHERE lower(u.email)=lower($1) AND m.organization_id=$2
         LIMIT 1`,
        [email, organizationId(req)]
      );
      if (memberRows[0]) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: { code: 'ALREADY_MEMBER', message: 'This email already belongs to the organization' }
        });
      }

      const { rows: activeInvitationRows } = await client.query(
        `SELECT id FROM invitations
         WHERE organization_id=$1
           AND lower(email)=lower($2)
           AND accepted_at IS NULL
           AND revoked_at IS NULL
           AND expires_at > now()
         LIMIT 1`,
        [organizationId(req), email]
      );
      if (activeInvitationRows[0]) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: { code: 'INVITATION_EXISTS', message: 'An active invitation already exists for this email' }
        });
      }

      const token = newInvitationToken();
      const { rows } = await client.query(
        `INSERT INTO invitations (
           id, organization_id, email, role, token_hash, invited_by, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, now() + ($7 || ' days')::interval)
         RETURNING id, email, role, expires_at, created_at`,
        [
          randomUUID(),
          organizationId(req),
          email,
          role,
          hashToken(token),
          req.user.id,
          String(INVITE_TTL_DAYS)
        ]
      );
      await client.query('COMMIT');
      client.release();
      client = null;

      const inviteUrlValue = `${appUrl()}/accept-invite?token=${encodeURIComponent(token)}`;
      let emailDelivery = { sent: false };

      try {
        emailDelivery = await sendInvitationEmail({
          to: rows[0].email,
          organizationName: req.user.organizationName,
          role: rows[0].role,
          inviteUrl: inviteUrlValue
        });
      } catch (error) {
        console.error('[email] invitation send failed:', error.message);
        emailDelivery = { sent: false, error: 'Email delivery failed' };
      }

      res.status(201).json({
        invitation: {
          ...invitationResponse(rows[0]),
          inviteUrl: inviteUrlValue,
          emailDelivery
        }
      });
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => {});
      next(error);
    } finally {
      client?.release();
    }
  });

  app.delete('/invitations/:invitationId', requireUserAuth, requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const { rows } = await query(
        `UPDATE invitations
         SET revoked_at=now()
         WHERE id=$1
           AND organization_id=$2
           AND accepted_at IS NULL
           AND revoked_at IS NULL
         RETURNING id`,
        [req.params.invitationId, organizationId(req)]
      );
      if (!rows[0]) {
        return res.status(404).json({
          error: { code: 'NOT_FOUND', message: 'Active invitation not found' }
        });
      }
      res.sendStatus(204);
    } catch (error) {
      next(error);
    }
  });

  app.get('/auth/invitations/:token', async (req, res, next) => {
    try {
      const token = String(req.params.token || '').trim();
      if (!token) {
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invitation token is required' } });
      }

      const { rows } = await query(
        `SELECT i.id, i.email, i.role, i.expires_at, i.accepted_at, i.revoked_at,
                o.name AS organization_name, o.status AS organization_status,
                EXISTS (SELECT 1 FROM users u WHERE lower(u.email)=lower(i.email)) AS account_exists
         FROM invitations i
         JOIN organizations o ON o.id=i.organization_id
         WHERE i.token_hash=$1
         LIMIT 1`,
        [hashToken(token)]
      );
      const invitation = rows[0];
      const status = invitationState(invitation);
      if (!invitation) {
        const error = invitationStateError(status);
        return res.status(error.status).json({ error: { code: error.code, message: error.message } });
      }

      res.json({
        invitation: {
          status,
          email: invitation.email,
          role: invitation.role,
          organizationName: invitation.organization_name,
          expiresAt: invitation.expires_at,
          accountExists: invitation.account_exists === true
        }
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/auth/accept-invite', async (req, res, next) => {
    let client;
    let attemptKey;
    try {
      const token = String(req.body?.token || '').trim();
      const password = String(req.body?.password || '');
      const displayName = String(req.body?.name || '').trim();

      if (!token || (req.authProvider !== 'clerk' && !password)) {
        return res.status(400).json({
          error: { code: 'VALIDATION_ERROR', message: 'Invitation token and password are required' }
        });
      }

      attemptKey = `${String(req.ip || 'unknown')}|${hashToken(token)}`;
      if (invitationAcceptanceLimiter.isLimited(attemptKey)) {
        return res.status(429).json({
          error: { code: 'RATE_LIMITED', message: 'Too many invitation acceptance attempts. Try again later.' }
        });
      }
      invitationAcceptanceLimiter.record(attemptKey);

      client = await pool.connect();
      await client.query('BEGIN');
      const execute = client.query.bind(client);
      const { rows: inviteRows } = await client.query(
        `SELECT i.id, i.organization_id, i.email, i.role, i.expires_at,
                i.accepted_at, i.revoked_at, o.name AS organization_name,
                o.status AS organization_status
         FROM invitations i
         JOIN organizations o ON o.id=i.organization_id
         WHERE i.token_hash=$1
         LIMIT 1
         FOR UPDATE`,
        [hashToken(token)]
      );
      const invitation = inviteRows[0];
      const status = invitationState(invitation);
      if (status !== 'pending') {
        await client.query('ROLLBACK');
        const error = invitationStateError(status);
        return res.status(error.status).json({ error: { code: error.code, message: error.message } });
      }

      if (req.authProvider === 'clerk') {
        const verifiedEmail = normalizeEmail(req.clerkVerifiedEmail);
        if (!verifiedEmail || verifiedEmail !== normalizeEmail(invitation.email)) {
          await client.query('ROLLBACK');
          return res.status(403).json({
            error: {
              code: 'INVITATION_EMAIL_MISMATCH',
              message: `Sign in with the invited email address ${invitation.email}`
            }
          });
        }

        const linkedResult = await client.query(
          `SELECT id, email, display_name, is_active, clerk_user_id
           FROM users
           WHERE clerk_user_id=$1
           LIMIT 1
           FOR UPDATE`,
          [req.clerkUserId]
        );
        const emailResult = await client.query(
          `SELECT id, email, display_name, is_active, clerk_user_id
           FROM users
           WHERE lower(email)=lower($1)
           LIMIT 1
           FOR UPDATE`,
          [verifiedEmail]
        );
        const linkedAccount = linkedResult.rows[0];
        const emailAccount = emailResult.rows[0];
        if (linkedAccount && emailAccount && linkedAccount.id !== emailAccount.id) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            error: {
              code: 'ACCOUNT_LINK_CONFLICT',
              message: 'This invitation email is already connected to another NeuroCrop account'
            }
          });
        }

        let account = linkedAccount || emailAccount;
        if (account?.clerk_user_id && account.clerk_user_id !== req.clerkUserId) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            error: {
              code: 'ACCOUNT_LINK_CONFLICT',
              message: 'This NeuroCrop account is already linked to another identity'
            }
          });
        }
        if (account && !account.is_active) {
          await client.query('ROLLBACK');
          return res.status(403).json({
            error: { code: 'ACCOUNT_DISABLED', message: 'This account is disabled' }
          });
        }

        if (!account) {
          const { rows } = await client.query(
            `INSERT INTO users (
               id, email, display_name, password_hash, clerk_user_id,
               is_active, last_login_at, created_at, updated_at
             )
             VALUES ($1, $2, $3, $4, $5, true, now(), now(), now())
             RETURNING id, email, display_name, is_active, clerk_user_id`,
            [
              randomUUID(),
              verifiedEmail,
              String(req.clerkDisplayName || verifiedEmail.split('@')[0]).trim(),
              hashUserPassword(randomBytes(48).toString('base64url')),
              req.clerkUserId
            ]
          );
          account = rows[0];
        } else {
          const { rows } = await client.query(
            `UPDATE users
             SET clerk_user_id=$1,
                 last_login_at=now(),
                 updated_at=now()
             WHERE id=$2 AND (clerk_user_id IS NULL OR clerk_user_id=$1)
             RETURNING id, email, display_name, is_active, clerk_user_id`,
            [req.clerkUserId, account.id]
          );
          account = rows[0];
          if (!account) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              error: { code: 'ACCOUNT_LINK_CONFLICT', message: 'The NeuroCrop account could not be linked' }
            });
          }
        }

        await client.query(
          `INSERT INTO organization_memberships (organization_id, user_id, role)
           VALUES ($1, $2, $3)
           ON CONFLICT (organization_id, user_id)
           DO UPDATE SET role=EXCLUDED.role`,
          [invitation.organization_id, account.id, invitation.role]
        );
        const acceptedInvitation = await client.query(
          `UPDATE invitations SET accepted_at=now()
           WHERE id=$1 AND accepted_at IS NULL AND revoked_at IS NULL
           RETURNING id`,
          [invitation.id]
        );
        if (!acceptedInvitation.rows[0]) throw new Error('Invitation was already accepted');

        await updateClerkSessionOrganization(
          req.clerkSessionId,
          account.id,
          invitation.organization_id,
          client.query.bind(client)
        );
        await client.query('COMMIT');
        invitationAcceptanceLimiter.reset(attemptKey);
        return res.status(201).json({
          user: {
            id: account.id,
            email: account.email,
            name: account.display_name,
            role: invitation.role,
            organizationId: invitation.organization_id,
            organizationName: invitation.organization_name
          }
        });
      }

      let account = await findUserForLogin(invitation.email, execute);
      if (account) {
        if (!account.is_active || !verifyUserPassword(password, account.password_hash)) {
          await client.query('ROLLBACK');
          return res.status(401).json({
            error: { code: 'INVALID_CREDENTIALS', message: 'Use the password for this existing account' }
          });
        }
      } else {
        if (!displayName) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: { code: 'VALIDATION_ERROR', message: 'Your name is required for a new account' }
          });
        }

        let passwordHash;
        try {
          passwordHash = hashUserPassword(password);
        } catch (error) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: { code: 'VALIDATION_ERROR', message: error.message }
          });
        }

        const { rows } = await client.query(
          `INSERT INTO users (id, email, display_name, password_hash)
           VALUES ($1, $2, $3, $4)
           RETURNING id, email, display_name, is_active`,
          [randomUUID(), invitation.email, displayName, passwordHash]
        );
        account = rows[0];
      }

      await client.query(
        `INSERT INTO organization_memberships (organization_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (organization_id, user_id)
         DO UPDATE SET role=EXCLUDED.role`,
        [invitation.organization_id, account.id, invitation.role]
      );
      const acceptedInvitation = await client.query(
        `UPDATE invitations SET accepted_at=now()
         WHERE id=$1 AND accepted_at IS NULL AND revoked_at IS NULL
         RETURNING id`,
        [invitation.id]
      );
      if (!acceptedInvitation.rows[0]) throw new Error('Invitation was already accepted');

      const session = await createUserSession(account.id, invitation.organization_id, execute);
      await client.query('UPDATE users SET last_login_at=now(), updated_at=now() WHERE id=$1', [account.id]);
      await client.query('COMMIT');
      invitationAcceptanceLimiter.reset(attemptKey);
      res.cookie('neurocrop_session', session.token, sessionCookieOptions());

      res.status(201).json({
        user: {
          id: account.id,
          email: account.email,
          name: account.display_name,
          role: invitation.role,
          organizationId: invitation.organization_id,
          organizationName: invitation.organization_name
        }
      });
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => {});
      next(error);
    } finally {
      client?.release();
    }
  });
}
