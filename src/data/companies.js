import { setContext } from './tx.js';
import { UserDeletedError } from './users.js';

const COLUMNS = 'c.id, c.name, c.created_at AS "createdAt"';

// Inserts the company and its creator as the first active member.
// The ID is drawn first because RLS only lets the new tenant's rows in.
export const insertCompany = async (client, { name, userId }) => {
  // FOR SHARE makes a concurrent deletion wait and then deactivate this membership too
  const { rows } = await client.query("SELECT 1 FROM users WHERE id = $1 AND status = 'active' FOR SHARE", [userId]);
  if (!rows.length) throw new UserDeletedError('The account was deleted');
  const { rows: [{ id }] } = await client.query('SELECT uuidv7() AS id');
  await setContext(client, { tenantId: id, userId });
  const { rows: [company] } = await client.query(
    `INSERT INTO companies AS c (id, name) VALUES ($1, $2) RETURNING ${COLUMNS}`, [id, name],
  );
  await client.query('INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2)', [id, userId]);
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

export const isActiveMember = async (client, { userId, tenantId }) => {
  await setContext(client, { tenantId, userId });
  return (await client.query(
    "SELECT EXISTS (SELECT 1 FROM memberships WHERE tenant_id = $1 AND user_id = $2 AND status = 'active') AS active",
    [tenantId, userId],
  )).rows[0].active;
};
