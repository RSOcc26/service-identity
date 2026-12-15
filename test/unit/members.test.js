import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../../src/app.js';

const USER = '0192f8e0-0000-7000-8000-000000000001';
const OTHER = '0192f8e0-0000-7000-8000-000000000002';
const TENANT = '0192f8e0-0000-7000-8000-0000000000c1';
const INVITE = '0192f8e0-0000-7000-8000-0000000000e1';

const contexts = {
  member: { sub: USER, tid: TENANT, idp_sub: 'kc-1', roles: [], rid: 'r1' },
  tenantless: { sub: USER, idp_sub: 'kc-1', roles: [], rid: 'r2' },
  newUser: { idp_sub: 'kc-new', roles: [], rid: 'r3' },
};
const verifyToken = async (token) => {
  if (!contexts[token]) throw new Error('invalid');
  return contexts[token];
};

const calls = [];
const record = (name) => async (...args) => { calls.push([name, ...args]); return { ok: true }; };
const members = Object.fromEntries(['list', 'setRole', 'remove', 'invite', 'invitations', 'revoke', 'myInvitations', 'accept', 'decline']
  .map((name) => [name, record(name)]));
const app = buildApp({ db: {}, verifyToken, users: {}, companies: {}, members });
const call = (method, url, token, payload) => app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });

test('company routes act on the tenant from the context, as the signed-in user', async () => {
  assert.equal((await call('GET', '/v1/memberships', 'member')).statusCode, 200);
  assert.deepEqual(calls.at(-1), ['list', TENANT, { status: 'active', limit: 25, offset: 0 }]);
  assert.equal((await call('PATCH', `/v1/memberships/${OTHER}`, 'member', { role: 'admin' })).statusCode, 200);
  assert.deepEqual(calls.at(-1), ['setRole', TENANT, OTHER, 'admin', { actorId: USER, correlationId: 'r1' }]);
  assert.equal((await call('POST', '/v1/invitations', 'member', { email: 'bor@test.local' })).statusCode, 201);
  assert.deepEqual(calls.at(-1), ['invite', TENANT, 'bor@test.local', { actorId: USER, correlationId: 'r1' }]);
  assert.equal((await call('DELETE', `/v1/invitations/${INVITE}`, 'member')).statusCode, 204);
  assert.deepEqual(calls.at(-1), ['revoke', TENANT, INVITE, { actorId: USER, correlationId: 'r1' }]);
});

test('removing yourself is recognised whatever the spelling of your ID', async () => {
  assert.equal((await call('DELETE', `/v1/memberships/${USER.toUpperCase()}`, 'member')).statusCode, 204);
  assert.deepEqual(calls.at(-1), ['remove', TENANT, USER, { actorId: USER, correlationId: 'r1' }]);
});

test('invitations to the user need no company', async () => {
  assert.equal((await call('GET', '/v1/me/invitations', 'tenantless')).statusCode, 200);
  assert.deepEqual(calls.at(-1), ['myInvitations', USER]);
  assert.equal((await call('POST', `/v1/me/invitations/${INVITE}/accept`, 'tenantless')).statusCode, 200);
  assert.deepEqual(calls.at(-1), ['accept', USER, INVITE, { actorId: USER, correlationId: 'r2' }]);
  assert.equal((await call('DELETE', `/v1/me/invitations/${INVITE}`, 'tenantless')).statusCode, 204);
  assert.deepEqual(calls.at(-1), ['decline', USER, INVITE]);
});

test('requests are validated and need an existing user', async () => {
  assert.equal((await call('PATCH', `/v1/memberships/${OTHER}`, 'member', { role: 'owner' })).statusCode, 400);
  assert.equal((await call('PATCH', '/v1/memberships/not-a-uuid', 'member', { role: 'admin' })).statusCode, 400);
  assert.equal((await call('POST', '/v1/invitations', 'member', { email: 'nope' })).statusCode, 400);
  assert.equal((await call('GET', '/v1/memberships?status=gone', 'member')).statusCode, 400);
  assert.equal((await call('POST', '/v1/me/invitations/x/accept', 'tenantless')).statusCode, 400);
  assert.equal((await call('GET', '/v1/me/invitations', 'newUser')).statusCode, 403);
});
