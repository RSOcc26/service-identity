import { withTransaction } from '../data/tx.js';
import { insertCompany, listCompaniesOf, findCompany, updateCompany, isActiveMember } from '../data/companies.js';
import { enqueueEvent } from '../data/outbox.js';
import { NotFoundError } from './users.js';

// Companies (tenants) and memberships. The tenant always comes from the verified context.
export const createCompanyService = ({ db }) => {
  // set_config is transaction-local, so even reads run in a transaction
  const tx = (fn) => withTransaction(db, fn);
  const found = (company) => {
    if (!company) throw new NotFoundError('Company not found');
    return company;
  };

  return {
    create: ({ name }, { userId, correlationId }) => tx(async (client) => {
      const company = await insertCompany(client, { name, userId });
      const tenantId = company.id;
      await enqueueEvent(client, {
        type: 'identity.company.created', key: tenantId, tenantId, data: { companyId: tenantId, createdBy: userId }, correlationId,
      });
      await enqueueEvent(client, {
        type: 'identity.membership.added', key: userId, tenantId, data: { userId, via: 'company-created' }, correlationId,
      });
      return company;
    }),

    listMine: (userId) => tx((client) => listCompaniesOf(client, userId)),

    get: async (tenantId) => found(await tx((client) => findCompany(client, tenantId))),

    // shortcut: any active member may rename, until Access defines a company-management role
    update: async (tenantId, changes) => found(await tx((client) => updateCompany(client, tenantId, changes))),

    isMember: (query) => tx((client) => isActiveMember(client, query)),
  };
};
