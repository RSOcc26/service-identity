import { setContext } from './tx.js';

const MEMBER = `m.user_id AS "userId", m.role, m.status, m.created_at AS "joinedAt",
  u.display_name AS "displayName", u.email`;

// One page of the company's members; deleted users appear with null name and email
export const listMemberships = async (client, tenantId, { status, limit, offset }) => {
  await setContext(client, { tenantId });
  const params = [tenantId, status === 'all' ? null : status];
  const filter = 'WHERE m.tenant_id = $1 AND ($2::text IS NULL OR m.status = $2)';
  const { rows: [{ count }] } = await client.query(`SELECT count(*) FROM memberships m ${filter}`, params);
  const { rows } = await client.query(
    `SELECT ${MEMBER} FROM memberships m JOIN users u ON u.id = m.user_id ${filter}
      ORDER BY u.display_name NULLS LAST, m.user_id LIMIT $3 OFFSET $4`,
    [...params, limit, offset],
  );
  return { items: rows, total: Number(count) };
};

export const findMembership = async (client, tenantId, userId) => {
  await setContext(client, { tenantId });
  return (await client.query(
    'SELECT role, status FROM memberships WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId],
  )).rows[0] ?? null;
};

// Locks the active admins, so concurrent demotions and removals cannot leave the company without one
export const lockAdmins = async (client, tenantId) => {
  await setContext(client, { tenantId });
  return (await client.query(
    "SELECT user_id FROM memberships WHERE tenant_id = $1 AND role = 'admin' AND status = 'active' FOR UPDATE", [tenantId],
  )).rows.map((r) => r.user_id);
};

export const setRole = async (client, tenantId, userId, role) => {
  await setContext(client, { tenantId });
  return (await client.query(
    `UPDATE memberships m SET role = $3, updated_at = now() FROM users u
      WHERE u.id = m.user_id AND m.tenant_id = $1 AND m.user_id = $2 AND m.status = 'active' RETURNING ${MEMBER}`,
    [tenantId, userId, role],
  )).rows[0] ?? null;
};

export const deactivateMembership = async (client, tenantId, userId) => {
  await setContext(client, { tenantId });
  return (await client.query(
    "UPDATE memberships SET status = 'inactive', updated_at = now() WHERE tenant_id = $1 AND user_id = $2 AND status = 'active'",
    [tenantId, userId],
  )).rowCount > 0;
};

// Adds the user as a member, or reactivates a former membership (as a plain member)
export const activateMembership = async (client, tenantId, userId) => {
  await setContext(client, { tenantId, userId });
  return (await client.query(
    `INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2)
      ON CONFLICT (tenant_id, user_id) DO UPDATE SET status = 'active', role = 'member', updated_at = now()
      RETURNING created_at AS "joinedAt"`,
    [tenantId, userId],
  )).rows[0];
};
