import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migrate } from '../../src/data/migrate.js';
import { upsertUser, anonymizeUser } from '../../src/data/users.js';
import { createCompanyService } from '../../src/domain/companies.js';
import { createMemberService } from '../../src/domain/members.js';
import { NotFoundError, ConflictError, ForbiddenError, createUserService } from '../../src/domain/users.js';
import { silentLogger } from '../unit/fake-db.js';

// Runs as the runtime role (RLS applies); every test is rolled back
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
// The services' own transactions run as savepoints, so the test's rollback still undoes them
const SAVEPOINT = { BEGIN: 'SAVEPOINT svc', COMMIT: 'RELEASE SAVEPOINT svc', ROLLBACK: 'ROLLBACK TO SAVEPOINT svc' };
const pool = {
  query: (sql, params) => db.query(sql, params),
  connect: async () => ({ query: (sql, params) => db.query(SAVEPOINT[sql] ?? sql, params), release() {} }),
};
const companies = createCompanyService({ db: pool });
const members = createMemberService({ db: pool });
const users = createUserService({ db: pool, idp: {}, logger: silentLogger });
const deleteUser = (user) => users.remove(user.id, { actorId: 'platform-admin', correlationId: 'r9' });

let ana, bor, cha, acme, other;
const as = (user) => ({ actorId: user.id, correlationId: 'r1' });
const roles = async (tenantId) => Object.fromEntries((await members.list(tenantId, { status: 'active', limit: 100, offset: 0 }))
  .items.map((m) => [m.userId, m.role]));
const join = async (user, company) => {
  const invitation = await members.invite(company.id, user.email, as(ana));
  return members.accept(user.id, invitation.id, { correlationId: 'r2' });
};

before(async () => {
  await migrate(silentLogger);
  await db.connect();
});
after(() => db.end());
beforeEach(async () => {
  await db.query('BEGIN');
  const n = `${Date.now()}-${Math.random()}`;
  [ana, bor, cha] = await Promise.all(['ana', 'bor', 'cha'].map((name) =>
    upsertUser(db, { sub: `kc-${name}-${n}`, email: `${name}-${n}@test.local`, name })));
  acme = await companies.create({ name: 'Acme' }, { userId: ana.id });
  other = await companies.create({ name: 'Other' }, { userId: cha.id });
});
afterEach(() => db.query('ROLLBACK'));

test('the creator is admin; an invited user sees the invitation, accepts it and joins as a member', async () => {
  const invitation = await members.invite(acme.id, bor.email.toUpperCase(), as(ana));
  assert.equal(invitation.userId, bor.id);
  assert.deepEqual((await members.invitations(acme.id, as(ana))).map((i) => i.id), [invitation.id]);
  const [mine] = await members.myInvitations(bor.id);
  assert.deepEqual([mine.companyName, mine.invitedBy], ['Acme', 'ana']);

  const joined = await members.accept(bor.id, invitation.id, { correlationId: 'r2' });
  assert.deepEqual([joined.id, joined.name], [acme.id, 'Acme']);
  assert.deepEqual(await roles(acme.id), { [ana.id]: 'admin', [bor.id]: 'member' });
  assert.deepEqual(await members.myInvitations(bor.id), []);
  const { rows } = await db.query("SELECT payload FROM outbox WHERE payload->>'correlationId' = 'r2'");
  assert.deepEqual(rows[0].payload.data, { userId: bor.id, via: 'invitation' });
});

test('inviting refuses unknown accounts, members and a second pending invitation', async () => {
  await assert.rejects(members.invite(acme.id, 'nobody@test.local', as(ana)), NotFoundError);
  await assert.rejects(members.invite(acme.id, ana.email, as(ana)), ConflictError);
  await members.invite(acme.id, bor.email, as(ana));
  await assert.rejects(members.invite(acme.id, bor.email, as(ana)), ConflictError);
});

test('only admins invite, list invitations, change roles and remove others; anyone can leave', async () => {
  await join(bor, acme);
  await assert.rejects(members.invite(acme.id, cha.email, as(bor)), ForbiddenError);
  await assert.rejects(members.invitations(acme.id, as(bor)), ForbiddenError);
  await assert.rejects(members.setRole(acme.id, bor.id, 'admin', as(bor)), ForbiddenError);
  await assert.rejects(members.remove(acme.id, ana.id, as(bor)), ForbiddenError);
  await members.remove(acme.id, bor.id, as(bor));
  assert.deepEqual(await roles(acme.id), { [ana.id]: 'admin' });
  // Leaving twice is a no-op
  await members.remove(acme.id, bor.id, as(bor));
});

test('the last admin cannot be demoted, removed or leave', async () => {
  await join(bor, acme);
  await assert.rejects(members.setRole(acme.id, ana.id, 'member', as(ana)), ConflictError);
  await assert.rejects(members.remove(acme.id, ana.id, as(ana)), ConflictError);
  await members.setRole(acme.id, bor.id, 'admin', as(ana));
  await members.remove(acme.id, ana.id, as(ana));
  assert.deepEqual(await roles(acme.id), { [bor.id]: 'admin' });
});

test('a removed member can be invited again and comes back as a member', async () => {
  await join(bor, acme);
  await members.setRole(acme.id, bor.id, 'admin', as(ana));
  await members.remove(acme.id, bor.id, as(ana));
  await join(bor, acme);
  assert.equal((await roles(acme.id))[bor.id], 'member');
});

test('declined and revoked invitations cannot be accepted', async () => {
  const declined = await members.invite(acme.id, bor.email, as(ana));
  await members.decline(bor.id, declined.id);
  await assert.rejects(members.accept(bor.id, declined.id, {}), NotFoundError);
  const revoked = await members.invite(acme.id, bor.email, as(ana));
  await members.revoke(acme.id, revoked.id, as(ana));
  await assert.rejects(members.accept(bor.id, revoked.id, {}), NotFoundError);
  await assert.rejects(members.revoke(acme.id, revoked.id, as(ana)), NotFoundError);
});

test('cross-tenant and cross-user access is refused', async () => {
  const toBor = await members.invite(acme.id, bor.email, as(ana));
  // Another company's admin can neither see nor revoke it, nor manage this company's members
  assert.deepEqual(await members.invitations(other.id, as(cha)), []);
  await assert.rejects(members.revoke(other.id, toBor.id, as(cha)), NotFoundError);
  await assert.rejects(members.invitations(acme.id, as(cha)), ForbiddenError);
  await assert.rejects(members.remove(acme.id, ana.id, as(cha)), ForbiddenError);
  await assert.rejects(members.setRole(other.id, ana.id, 'member', as(cha)), NotFoundError);
  // Someone else cannot accept or decline it, or see it
  await assert.rejects(members.accept(cha.id, toBor.id, {}), NotFoundError);
  await assert.rejects(members.decline(cha.id, toBor.id), NotFoundError);
  assert.deepEqual(await members.myInvitations(cha.id), []);
  assert.equal((await members.list(other.id, { status: 'all', limit: 100, offset: 0 })).total, 1);
});

test('a deleted user cannot accept, and drops out of the pending list', async () => {
  const invitation = await members.invite(acme.id, bor.email, as(ana));
  await anonymizeUser(db, bor.id);
  await assert.rejects(members.accept(bor.id, invitation.id, {}));
  assert.deepEqual(await members.invitations(acme.id, as(ana)), []);
});

test('deleting the only admin makes the longest-standing member admin', async () => {
  await join(bor, acme);
  await join(cha, acme);
  await deleteUser(ana);
  assert.deepEqual(await roles(acme.id), { [bor.id]: 'admin', [cha.id]: 'member' });
});

test('deleting the last member deactivates the company and revokes its invitations', async () => {
  const pending = await members.invite(acme.id, bor.email, as(ana));
  await deleteUser(ana);
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [acme.id]);
  assert.equal((await db.query('SELECT status FROM companies WHERE id = $1', [acme.id])).rows[0].status, 'deactivated');
  assert.deepEqual(await members.myInvitations(bor.id), []);
  await assert.rejects(members.accept(bor.id, pending.id, {}), NotFoundError);
  const { rows } = await db.query("SELECT payload->>'type' AS type FROM outbox WHERE payload->>'correlationId' = 'r9' ORDER BY id");
  assert.deepEqual(rows.map((r) => r.type), ['identity.user.deleted', 'identity.membership.removed', 'identity.company.deactivated']);
  // The other company is untouched
  assert.deepEqual(await roles(other.id), { [cha.id]: 'admin' });
});
