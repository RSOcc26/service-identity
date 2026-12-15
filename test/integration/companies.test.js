import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migrate } from '../../src/data/migrate.js';
import { upsertUser, deactivateMemberships, anonymizeUser, UserDeletedError } from '../../src/data/users.js';
import { insertCompany, listCompaniesOf, findCompany, updateCompany, isActiveMember } from '../../src/data/companies.js';
import { createCompanyService } from '../../src/domain/companies.js';
import { silentLogger } from '../unit/fake-db.js';

// Runs as the runtime role (RLS applies); every test is rolled back
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });

let ana, bor;

// The service's own transaction runs as a savepoint, so the test's rollback still undoes it
const SAVEPOINT = { BEGIN: 'SAVEPOINT svc', COMMIT: 'RELEASE SAVEPOINT svc', ROLLBACK: 'ROLLBACK TO SAVEPOINT svc' };
const pool = { connect: async () => ({ query: (sql, params) => db.query(SAVEPOINT[sql] ?? sql, params), release() {} }) };

before(async () => {
  await migrate(silentLogger);
  await db.connect();
});
after(() => db.end());
beforeEach(async () => {
  await db.query('BEGIN');
  const n = `${Date.now()}-${Math.random()}`;
  ana = await upsertUser(db, { sub: `kc-a-${n}`, email: `a-${n}@test.local`, name: 'Ana' });
  bor = await upsertUser(db, { sub: `kc-b-${n}`, email: `b-${n}@test.local`, name: 'Bor' });
});
afterEach(() => db.query('ROLLBACK'));

test('creating a company makes the creator an active member', async () => {
  const company = await insertCompany(db, { name: 'Kovinarstvo', userId: ana.id });
  assert.equal(company.name, 'Kovinarstvo');
  assert.ok(company.createdAt);
  assert.equal(await isActiveMember(db, { userId: ana.id, tenantId: company.id }), true);
  assert.deepEqual((await listCompaniesOf(db, ana.id)).map((c) => c.id), [company.id]);
});

test('a user lists only the companies they are an active member of', async () => {
  const a = await insertCompany(db, { name: 'B company', userId: ana.id });
  const b = await insertCompany(db, { name: 'A company', userId: ana.id });
  await insertCompany(db, { name: 'Other', userId: bor.id });
  assert.deepEqual((await listCompaniesOf(db, ana.id)).map((c) => c.id), [b.id, a.id]);
  await deactivateMemberships(db, ana.id);
  assert.deepEqual(await listCompaniesOf(db, ana.id), []);
});

test('cross-tenant access is refused', async () => {
  const mine = await insertCompany(db, { name: 'Mine', userId: ana.id });
  const theirs = await insertCompany(db, { name: 'Theirs', userId: bor.id });
  assert.equal(await isActiveMember(db, { userId: ana.id, tenantId: theirs.id }), false);
  assert.equal(await isActiveMember(db, { userId: bor.id, tenantId: mine.id }), false);
  // Rows of another tenant are invisible and unchangeable through the tenant context
  await db.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', '', true)", [mine.id]);
  assert.equal((await db.query('UPDATE companies SET name = $2 WHERE id = $1', [theirs.id, 'Hacked'])).rowCount, 0);
  assert.equal((await findCompany(db, theirs.id)).name, 'Theirs');
});

test('the current company can be read and renamed', async () => {
  const company = await insertCompany(db, { name: 'Old', userId: ana.id });
  assert.equal((await updateCompany(db, company.id, { name: 'New' })).name, 'New');
  assert.equal((await findCompany(db, company.id)).name, 'New');
});

test('an inactive membership, an unknown user or company is not a member', async () => {
  const company = await insertCompany(db, { name: 'Kovinarstvo', userId: ana.id });
  await deactivateMemberships(db, ana.id);
  assert.equal(await isActiveMember(db, { userId: ana.id, tenantId: company.id }), false);
  const [{ x }] = (await db.query('SELECT uuidv7() x')).rows;
  assert.equal(await isActiveMember(db, { userId: x, tenantId: company.id }), false);
  assert.equal(await isActiveMember(db, { userId: ana.id, tenantId: x }), false);
  assert.equal(await findCompany(db, x), null);
});

test('the service creates company, membership and both events in one transaction', async () => {
  const company = await createCompanyService({ db: pool }).create({ name: 'Kovinarstvo' }, { userId: ana.id, correlationId: 'r1' });
  assert.equal(await isActiveMember(db, { userId: ana.id, tenantId: company.id }), true);
  const { rows } = await db.query("SELECT payload FROM outbox WHERE payload->>'tenantId' = $1 ORDER BY id", [company.id]);
  assert.deepEqual(rows.map((r) => r.payload.type), ['identity.company.created', 'identity.membership.added']);
});

test('a deleted user cannot create a company', async () => {
  await anonymizeUser(db, ana.id);
  await assert.rejects(createCompanyService({ db: pool }).create({ name: 'X' }, { userId: ana.id }), UserDeletedError);
});
