import { setContext } from './tx.js';

export class PendingInvitationError extends Error {}

const INVITATION = `i.id, i.status, i.created_at AS "createdAt", i.user_id AS "userId",
  u.display_name AS "displayName", u.email`;

export const createInvitation = async (client, tenantId, { userId, invitedBy }) => {
  await setContext(client, { tenantId });
  try {
    const { rows: [{ id }] } = await client.query(
      'INSERT INTO invitations (tenant_id, user_id, invited_by) VALUES ($1, $2, $3) RETURNING id', [tenantId, userId, invitedBy],
    );
    return (await client.query(`SELECT ${INVITATION} FROM invitations i JOIN users u ON u.id = i.user_id WHERE i.id = $1`, [id])).rows[0];
  } catch (err) {
    if (err.code === '23505' && err.constraint === 'invitations_pending_key') throw new PendingInvitationError('Already invited');
    throw err;
  }
};

// Pending invitations of the company; those to users deleted since are left out
export const listPendingInvitations = async (client, tenantId) => {
  await setContext(client, { tenantId });
  return (await client.query(
    `SELECT ${INVITATION} FROM invitations i JOIN users u ON u.id = i.user_id
      WHERE i.tenant_id = $1 AND i.status = 'pending' AND u.status = 'active' ORDER BY i.created_at, i.id`,
    [tenantId],
  )).rows;
};

export const revokeInvitation = async (client, tenantId, id) => {
  await setContext(client, { tenantId });
  return (await client.query(
    "UPDATE invitations SET status = 'revoked', updated_at = now() WHERE id = $1 AND tenant_id = $2 AND status = 'pending'",
    [id, tenantId],
  )).rowCount > 0;
};

// The user's pending invitations from every company, with who invited them
export const listInvitationsOf = async (client, userId) => {
  await setContext(client, { userId });
  return (await client.query(
    `SELECT i.id, i.tenant_id AS "companyId", c.name AS "companyName", inviter.display_name AS "invitedBy",
        i.created_at AS "createdAt"
      FROM invitations i JOIN companies c ON c.id = i.tenant_id JOIN users inviter ON inviter.id = i.invited_by
      WHERE i.user_id = $1 AND i.status = 'pending' ORDER BY i.created_at, i.id`,
    [userId],
  )).rows;
};

// Accepts or declines a pending invitation of this user; returns its company ID, or null
export const answerInvitation = async (client, userId, id, status) => {
  await setContext(client, { userId });
  return (await client.query(
    `UPDATE invitations SET status = $3, updated_at = now() WHERE id = $1 AND user_id = $2 AND status = 'pending'
      RETURNING tenant_id AS "tenantId"`,
    [id, userId, status],
  )).rows[0]?.tenantId ?? null;
};
