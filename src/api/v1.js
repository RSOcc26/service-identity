import { toUser, UserDeletedError } from '../data/users.js';
import { NotFoundError, ConflictError, ForbiddenError, PLATFORM_ADMIN } from '../domain/users.js';
import { IdpUnavailableError } from '../idp/keycloak.js';
import { sendProblem as problem } from './problem.js';

// The pattern rejects the urn:uuid: form that the uuid format allows but PostgreSQL does not
const uuid = { type: 'string', format: 'uuid', pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' };
const name = { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' };
const companyBody = { type: 'object', additionalProperties: false, properties: { name: { ...name, maxLength: 200 } } };

// Version 1 API routes; every route requires the gateway's tenant context
export const v1 = async (app, { verifyToken, users, companies, members }) => {
  app.addHook('onRequest', async (req, reply) => {
    try {
      req.claims = await verifyToken(req.headers.authorization?.replace(/^Bearer /, ''));
    } catch {
      return problem(reply, 401, 'Unauthorized');
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err.validation) return problem(reply, 400, 'Bad Request', err.message);
    if (err instanceof NotFoundError) return problem(reply, 404, 'Not Found', err.message);
    if (err instanceof ConflictError) return problem(reply, 409, 'Conflict', err.message);
    if (err instanceof ForbiddenError) return problem(reply, 403, 'Forbidden', err.message);
    if (err instanceof UserDeletedError) return problem(reply, 403, 'Forbidden', 'This account was deleted.');
    if (err instanceof IdpUnavailableError) {
      req.log.error({ err }, 'identity provider unavailable');
      return problem(reply, 503, 'Service Unavailable', 'Account changes are temporarily unavailable.');
    }
    // Fastify's own client errors (malformed JSON, wrong content type, too large)
    if (err.statusCode >= 400 && err.statusCode < 500) return problem(reply, err.statusCode, 'Bad Request', err.message);
    req.log.error({ err }, 'unhandled error');
    return problem(reply, 500, 'Internal Server Error');
  });

  const ctx = (req) => ({ correlationId: req.claims.rid, actorId: req.claims.sub });

  // The signed-in user, created on first sign-in from the provider's claims
  app.get('/me', async (req, reply) => {
    if (!req.claims.idp_sub || !req.claims.email) return problem(reply, 401, 'Unauthorized');
    const user = await users.signIn({
      sub: req.claims.idp_sub,
      email: req.claims.email,
      name: req.claims.name,
      givenName: req.claims.given_name,
      familyName: req.claims.family_name,
      emailVerified: req.claims.email_verified === true,
      issuedAt: req.claims.idp_iat,
    }, ctx(req));
    const { id, email, displayName, locale } = user;
    return { id, email, displayName, locale, platformRoles: req.claims.roles ?? [] };
  });

  // Platform administration (ADR-0003): only for the platform-admin role
  app.register(async (admin) => {
    admin.addHook('preHandler', async (req, reply) => {
      // sub is needed to know who acts (audit, no self-delete)
      if (!req.claims.sub || !req.claims.roles?.includes(PLATFORM_ADMIN)) return problem(reply, 403, 'Forbidden');
    });

    admin.get('/users', {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            search: { type: 'string', maxLength: 100 },
            status: { enum: ['active', 'deleted', 'all'], default: 'active' },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
            offset: { type: 'integer', minimum: 0, default: 0 },
          },
        },
      },
    }, async (req) => {
      const { items, total } = await users.list(req.query);
      return { items: items.map(toUser), total };
    });

    admin.get('/users/:id', { schema: { params: { type: 'object', properties: { id: uuid } } } },
      async (req) => toUser(await users.get(req.params.id)));

    admin.patch('/users/:id', {
      schema: {
        params: { type: 'object', properties: { id: uuid } },
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: { email: { type: 'string', format: 'email', maxLength: 254 }, givenName: name, familyName: name },
        },
      },
    }, async (req) => toUser(await users.update(req.params.id, req.body, ctx(req))));

    admin.delete('/users/:id', { schema: { params: { type: 'object', properties: { id: uuid } } } },
      async (req, reply) => {
        await users.remove(req.params.id, ctx(req));
        return reply.code(204).send();
      });
  }, { prefix: '/admin' });

  // Companies act for an existing user (sub); /company is the tenant the gateway validated (tid)
  app.register(async (member) => {
    member.addHook('preHandler', async (req, reply) => {
      if (!req.claims.sub) return problem(reply, 403, 'Forbidden');
    });

    member.get('/me/companies', async (req) => companies.listMine(req.claims.sub));

    member.post('/companies', { schema: { body: { ...companyBody, required: ['name'] } } }, async (req, reply) => {
      const company = await companies.create(req.body, { userId: req.claims.sub, correlationId: req.claims.rid });
      return reply.code(201).header('location', '/v1/company').send(company);
    });

    member.get('/company', async (req) => companies.get(req.claims.tid));

    member.patch('/company', { schema: { body: { ...companyBody, minProperties: 1 } } },
      async (req) => companies.update(req.claims.tid, req.body));

    // Members and invitations of the current company (tid); the service checks the admin role
    const actor = (req) => ({ actorId: req.claims.sub, correlationId: req.claims.rid });
    // :userId is lower-cased, so another spelling of your own ID still counts as you (leaving, not removing)
    const memberParams = { schema: { params: { type: 'object', properties: { userId: uuid } } } };
    const idParams = { schema: { params: { type: 'object', properties: { id: uuid } } } };

    member.get('/memberships', {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { enum: ['active', 'inactive', 'all'], default: 'active' },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
            offset: { type: 'integer', minimum: 0, default: 0 },
          },
        },
      },
    }, async (req) => members.list(req.claims.tid, req.query));

    member.patch('/memberships/:userId', {
      schema: {
        ...memberParams.schema,
        body: { type: 'object', additionalProperties: false, required: ['role'], properties: { role: { enum: ['admin', 'member'] } } },
      },
    }, async (req) => members.setRole(req.claims.tid, req.params.userId.toLowerCase(), req.body.role, actor(req)));

    member.delete('/memberships/:userId', memberParams, async (req, reply) => {
      await members.remove(req.claims.tid, req.params.userId.toLowerCase(), actor(req));
      return reply.code(204).send();
    });

    member.get('/invitations', async (req) => members.invitations(req.claims.tid, actor(req)));

    member.post('/invitations', {
      schema: {
        body: {
          type: 'object', additionalProperties: false, required: ['email'], properties: { email: { type: 'string', format: 'email', maxLength: 254 } },
        },
      },
    }, async (req, reply) => reply.code(201).send(await members.invite(req.claims.tid, req.body.email, actor(req))));

    member.delete('/invitations/:id', idParams, async (req, reply) => {
      await members.revoke(req.claims.tid, req.params.id, actor(req));
      return reply.code(204).send();
    });

    // Invitations to the signed-in user, from any company (no tid)
    member.get('/me/invitations', async (req) => members.myInvitations(req.claims.sub));

    member.post('/me/invitations/:id/accept', idParams,
      async (req) => members.accept(req.claims.sub, req.params.id, actor(req)));

    member.delete('/me/invitations/:id', idParams, async (req, reply) => {
      await members.decline(req.claims.sub, req.params.id);
      return reply.code(204).send();
    });
  });

  // Gateway-only: is the user an active member of the company? "No" is a 200 too, so it can be cached
  app.get('/internal/memberships/check', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false, required: ['userId', 'tenantId'], properties: { userId: uuid, tenantId: uuid },
      },
    },
  }, async (req, reply) => {
    if (req.claims.svc !== 'gateway') return problem(reply, 403, 'Forbidden');
    return { active: await companies.isMember(req.query) };
  });

  // Gateway-only: resolves a provider subject to the CompanyCentral user
  app.get('/internal/users/by-subject/:sub', async (req, reply) => {
    if (req.claims.svc !== 'gateway') return problem(reply, 403, 'Forbidden');
    const user = await users.bySubject(req.params.sub);
    if (!user) return problem(reply, 404, 'Not Found');
    return { id: user.id, status: user.status };
  });
};
