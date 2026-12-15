import { withTransaction } from '../data/tx.js';
import { findActiveByEmail, lockActiveUser } from '../data/users.js';
import { lockActiveCompany } from '../data/companies.js';
import {
  listMemberships, findMembership, lockAdmins, setRole, deactivateMembership, activateMembership,
} from '../data/memberships.js';
import {
  createInvitation, listPendingInvitations, revokeInvitation, listInvitationsOf, answerInvitation, PendingInvitationError,
} from '../data/invitations.js';
import { enqueueEvent } from '../data/outbox.js';
import { NotFoundError, ConflictError, ForbiddenError } from './users.js';

// Members and in-app invitations of a company. Roles are `admin` and `member`
// until Access defines company roles; every company keeps at least one admin.
export const createMemberService = ({ db }) => {
  const tx = (fn) => withTransaction(db, fn);

  const requireAdmin = async (client, tenantId, actorId) => {
    const actor = await findMembership(client, tenantId, actorId);
    if (actor?.status !== 'active' || actor.role !== 'admin') throw new ForbiddenError('Only company admins can do this');
  };

  const lastAdmin = async (client, tenantId, userId) => {
    const admins = await lockAdmins(client, tenantId);
    return admins.length === 1 && admins[0] === userId;
  };

  return {
    list: (tenantId, query) => tx((client) => listMemberships(client, tenantId, query)),

    setRole: (tenantId, userId, role, { actorId }) => tx(async (client) => {
      await requireAdmin(client, tenantId, actorId);
      if (role === 'member' && await lastAdmin(client, tenantId, userId)) {
        throw new ConflictError('The company needs at least one admin');
      }
      const member = await setRole(client, tenantId, userId, role);
      if (!member) throw new NotFoundError('Member not found');
      return member;
    }),

    // An admin removes someone, or any member leaves; idempotent
    remove: (tenantId, userId, { actorId, correlationId }) => tx(async (client) => {
      const self = userId === actorId;
      if (!self) await requireAdmin(client, tenantId, actorId);
      if (!await findMembership(client, tenantId, userId)) throw new NotFoundError('Member not found');
      if (await lastAdmin(client, tenantId, userId)) throw new ConflictError('The company needs at least one admin');
      if (!await deactivateMembership(client, tenantId, userId)) return;
      await enqueueEvent(client, {
        type: 'identity.membership.removed', key: userId, tenantId,
        data: { userId, reason: self ? 'left' : 'removed-by-admin' }, correlationId,
      });
    }),

    invite: (tenantId, email, { actorId }) => tx(async (client) => {
      await requireAdmin(client, tenantId, actorId);
      const user = await findActiveByEmail(client, email);
      if (!user) throw new NotFoundError('No CompanyCentral account has this email');
      if ((await findMembership(client, tenantId, user.id))?.status === 'active') {
        throw new ConflictError('This user is already a member');
      }
      return createInvitation(client, tenantId, { userId: user.id, invitedBy: actorId }).catch((err) => {
        throw err instanceof PendingInvitationError ? new ConflictError('This user is already invited') : err;
      });
    }),

    invitations: (tenantId, { actorId }) => tx(async (client) => {
      await requireAdmin(client, tenantId, actorId);
      return listPendingInvitations(client, tenantId);
    }),

    revoke: (tenantId, id, { actorId }) => tx(async (client) => {
      await requireAdmin(client, tenantId, actorId);
      if (!await revokeInvitation(client, tenantId, id)) throw new NotFoundError('No pending invitation with this ID');
    }),

    myInvitations: (userId) => tx((client) => listInvitationsOf(client, userId)),

    // Returns the company joined, as listed for the user
    accept: (userId, id, { correlationId }) => tx(async (client) => {
      await lockActiveUser(client, userId);
      const tenantId = await answerInvitation(client, userId, id, 'accepted');
      const company = tenantId && await lockActiveCompany(client, tenantId);
      if (!company) throw new NotFoundError('No pending invitation with this ID');
      const { joinedAt } = await activateMembership(client, tenantId, userId);
      await enqueueEvent(client, {
        type: 'identity.membership.added', key: userId, tenantId, data: { userId, via: 'invitation' }, correlationId,
      });
      return { id: tenantId, name: company.name, joinedAt };
    }),

    decline: (userId, id) => tx(async (client) => {
      if (!await answerInvitation(client, userId, id, 'declined')) throw new NotFoundError('No pending invitation with this ID');
    }),
  };
};
