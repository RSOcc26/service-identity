import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../../src/app.js';
import { NotFoundError } from '../../src/domain/users.js';

const USER = '0192f8e0-0000-7000-8000-000000000001';
const TENANT = '0192f8e0-0000-7000-8000-0000000000c1';
const company = { id: TENANT, name: 'Kovinarstvo', createdAt: '2026-12-15T08:00:00.000Z' };

const contexts = {
  member: { sub: USER, tid: TENANT, idp_sub: 'kc-1', roles: [], rid: 'r1' },
  tenantless: { sub: USER, idp_sub: 'kc-1', roles: [], rid: 'r2' },
  newUser: { idp_sub: 'kc-new', roles: [], rid: 'r3' },
  gateway: { svc: 'gateway', rid: 'r4' },
};
const verifyToken = async (token) => {
  if (!contexts[token]) throw new Error('invalid');
  return contexts[token];
};

const calls = [];
const companies = {
  create: async (body, ctx) => { calls.push(['create', body, ctx]); return company; },
  listMine: async (userId) => [{ id: TENANT, name: company.name, joinedAt: company.createdAt, userId }],
  get: async (tenantId) => { if (tenantId !== TENANT) throw new NotFoundError('Company not found'); return company; },
  update: async (tenantId, changes) => {
    if (tenantId !== TENANT) throw new NotFoundError('Company not found');
    return { ...company, ...changes };
  },
  isMember: async (q) => { calls.push(['isMember', { ...q }]); return q.tenantId === TENANT; },
};
const app = buildApp({ db: {}, verifyToken, users: {}, companies });
const call = (method, url, token, payload) => app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });

test('POST /v1/companies creates the company for the signed-in user', async () => {
  const res = await call('POST', '/v1/companies', 'tenantless', { name: 'Kovinarstvo' });
  assert.equal(res.statusCode, 201);
  assert.equal(res.headers.location, '/v1/company');
  assert.deepEqual(res.json(), company);
  assert.deepEqual(calls.at(-1), ['create', { name: 'Kovinarstvo' }, { userId: USER, correlationId: 'r2' }]);
});

test('POST /v1/companies validates the name', async () => {
  for (const body of [{}, { name: '  ' }, { name: 'x'.repeat(201) }, { name: 'A', id: TENANT }]) {
    assert.equal((await call('POST', '/v1/companies', 'tenantless', body)).statusCode, 400);
  }
});

test('company routes need an existing user', async () => {
  for (const [method, url, body] of [['GET', '/v1/me/companies'], ['POST', '/v1/companies', { name: 'A' }], ['GET', '/v1/company']]) {
    assert.equal((await call(method, url, 'newUser', body)).statusCode, 403);
    assert.equal((await call(method, url, 'gateway', body)).statusCode, 403);
    assert.equal((await call(method, url, 'nobody', body)).statusCode, 401);
  }
});

test('GET /v1/me/companies lists the user\'s companies', async () => {
  const res = await call('GET', '/v1/me/companies', 'tenantless');
  assert.equal(res.statusCode, 200);
  assert.equal(res.json()[0].userId, USER);
});

test('/v1/company serves only the tenant from the context', async () => {
  assert.deepEqual((await call('GET', '/v1/company', 'member')).json(), company);
  assert.equal((await call('GET', '/v1/company', 'tenantless')).statusCode, 404);
  const res = await call('PATCH', '/v1/company', 'member', { name: 'Kovinarstvo d.o.o.' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().name, 'Kovinarstvo d.o.o.');
  assert.equal((await call('PATCH', '/v1/company', 'member', {})).statusCode, 400);
});

test('the membership check is only for the gateway and validates its query', async () => {
  const url = `/v1/internal/memberships/check?userId=${USER}&tenantId=${TENANT}`;
  assert.deepEqual((await call('GET', url, 'gateway')).json(), { active: true });
  assert.deepEqual(calls.at(-1), ['isMember', { userId: USER, tenantId: TENANT }]);
  assert.deepEqual((await call('GET', `/v1/internal/memberships/check?userId=${USER}&tenantId=${USER}`, 'gateway')).json(), { active: false });
  assert.equal((await call('GET', url, 'member')).statusCode, 403);
  assert.equal((await call('GET', `/v1/internal/memberships/check?userId=${USER}`, 'gateway')).statusCode, 400);
  assert.equal((await call('GET', `/v1/internal/memberships/check?userId=x&tenantId=${TENANT}`, 'gateway')).statusCode, 400);
});
