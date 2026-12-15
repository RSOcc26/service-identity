# Events

> The contract is [`asyncapi.yaml`](asyncapi.yaml) (AsyncAPI 3.0): topic, message
> schemas, delivery guarantees and the planned events. This page is a summary;
> `test/unit/events-contract.test.js` checks the code against the contract.

Published to `identity.events` through the transactional outbox (architecture
§5): the event is written in the same transaction as the change and published
by the relay, so delivery is at-least-once. The message key is the user ID,
or the company ID for company events.
Events carry IDs only, never personal data.

Envelope fields: `id`, `type`, `version`, `occurredAt`, `tenantId` (the
company; `null` for user events), `correlationId`, `producer` (`service-identity`), `data`.

| Type | Version | `data` | Meaning |
|---|---|---|---|
| `identity.user.updated` | 1 | `{ userId }` | The user's email or names changed (admin edit, sign-in or reconciliation); read the user again if you cache profile data |
| `identity.user.deleted` | 1 | `{ userId, reason }` | The user was anonymized; `reason` is `deleted-by-admin` or `account-removed` (gone at Keycloak). Remove or anonymize any personal data you copied; keep references to the ID |
| `identity.company.created` | 1 | `{ companyId, createdBy }` | A company was created; `createdBy` is its first member. `tenantId` equals `companyId` |
| `identity.membership.added` | 1 | `{ userId, via }` | A user became an active member of the company in `tenantId`; `via` is `company-created` or `invitation` (an accepted invitation; also a former member rejoining) |
| `identity.membership.removed` | 1 | `{ userId, reason }` | The membership in `tenantId` was deactivated; `reason` is `removed-by-admin`, `left` or `user-deleted` (one event per company). Drop roles and cached access for that user in that company |
| `identity.company.deactivated` | 1 | `{ companyId, reason }` | The company's last member was deleted (`reason: no-members`); the company is soft-deleted, its pending invitations revoked. Stop work for this tenant, keep its data |
