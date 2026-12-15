import { setContext } from './tx.js';
import { lockActiveUser } from './users.js';

const COLUMNS = 'c.id, c.name, c.created_at AS "createdAt"';

// Inserts the company and its creator as the first active member.
// The ID is drawn first because RLS only lets the new tenant's rows in.
export const insertCompany = async (client, { name, userId }) => {
  await lockActiveUser(client, userId);
  const { rows: [{ id }] } = await client.query('SELECT uuidv7() AS id');
  await setContext(client, { tenantId: id, userId });
  const { rows: [company] } = await client.query(
    `INSERT INTO companies AS c (id, name) VALUES ($1, $2) RETURNING ${COLUMNS}`, [id, name],
  );
  await client.query("INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'admin')", [id, userId]);
  return company;
};

export const listCompaniesOf = async (client, userId) => {
  await setContext(client, { userId });
  return (await client.query(
    `SELECT c.id, c.name, m.created_at AS "joinedAt" FROM memberships m JOIN companies c ON c.id = m.tenant_id
      WHERE m.user_id = $1 AND m.status = 'active' ORDER BY c.name, c.id`,
    [userId],
  )).rows;
};

// Only the tenant in context: the user's other memberships must not widen what is visible
export const findCompany = async (client, tenantId) => {
  await setContext(client, { tenantId });
  return (await client.query(`SELECT ${COLUMNS} FROM companies c WHERE c.id = $1`, [tenantId])).rows[0] ?? null;
};

export const updateCompany = async (client, tenantId, { name }) => {
  await setContext(client, { tenantId });
  return (await client.query(
    `UPDATE companies AS c SET name = $2, updated_at = now() WHERE c.id = $1 RETURNING ${COLUMNS}`,
    [tenantId, name],
  )).rows[0] ?? null;
};

// Locks an active company, so it cannot be deactivated while a member joins; null if deactivated
export const lockActiveCompany = async (client, tenantId) => {
  await setContext(client, { tenantId });
  return (await client.query(
    "SELECT name FROM companies WHERE id = $1 AND status = 'active' FOR SHARE", [tenantId],
  )).rows[0] ?? null;
};

// After a deleted user's membership ended: keeps the company manageable, or ends it.
// No active admin left: the longest-standing member becomes admin ('promoted').
// No active member left: the company is deactivated and its invitations revoked ('deactivated').
export const keepAdminOrDeactivate = async (client, tenantId) => {
  await setContext(client, { tenantId });
  await client.query('SELECT 1 FROM companies WHERE id = $1 FOR UPDATE', [tenantId]);
  const { rows: [first] } = await client.query(
    `SELECT user_id, bool_or(role = 'admin') OVER () AS "hasAdmin" FROM memberships
      WHERE tenant_id = $1 AND status = 'active' ORDER BY created_at, user_id LIMIT 1`,
    [tenantId],
  );
  if (!first) {
    await client.query("UPDATE companies SET status = 'deactivated', updated_at = now() WHERE id = $1", [tenantId]);
    await client.query(
      "UPDATE invitations SET status = 'revoked', updated_at = now() WHERE tenant_id = $1 AND status = 'pending'", [tenantId],
    );
    return 'deactivated';
  }
  if (first.hasAdmin) return null;
  await client.query(
    "UPDATE memberships SET role = 'admin', updated_at = now() WHERE tenant_id = $1 AND user_id = $2", [tenantId, first.user_id],
  );
  return 'promoted';
};

export const isActiveMember = async (client, { userId, tenantId }) => {
  await setContext(client, { tenantId, userId });
  return (await client.query(
    "SELECT EXISTS (SELECT 1 FROM memberships WHERE tenant_id = $1 AND user_id = $2 AND status = 'active') AS active",
    [tenantId, userId],
  )).rows[0].active;
};
