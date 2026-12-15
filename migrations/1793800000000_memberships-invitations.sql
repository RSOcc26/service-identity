-- Up Migration

-- Company roles until Access defines them; the creator of a company is its first admin
ALTER TABLE memberships
  ADD COLUMN role text NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member'));
-- Every membership so far is a company creator's. FORCE RLS applies to the owner too.
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
UPDATE memberships SET role = 'admin';
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

-- In-app invitations of existing users (no email, no tokens)
CREATE TABLE invitations (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid NOT NULL REFERENCES companies (id),
  user_id    uuid NOT NULL REFERENCES users (id),
  invited_by uuid NOT NULL REFERENCES users (id),
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX invitations_pending_key ON invitations (tenant_id, user_id) WHERE status = 'pending';
CREATE INDEX invitations_user_idx ON invitations (user_id) WHERE status = 'pending';

ALTER TABLE invitations ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON invitations USING (tenant_id = app_tenant_id());
-- The invitee sees and answers their own invitations from any company
CREATE POLICY invitee ON invitations FOR SELECT USING (user_id = app_user_id());
CREATE POLICY invitee_answer ON invitations FOR UPDATE USING (user_id = app_user_id());
-- ...and the name of a company that invited them
CREATE POLICY invited_read ON companies FOR SELECT
  USING (id IN (SELECT tenant_id FROM invitations WHERE user_id = app_user_id() AND status = 'pending'));

GRANT SELECT, INSERT, UPDATE ON invitations TO identity_app;

-- Down Migration

DROP POLICY invited_read ON companies;
DROP TABLE invitations;
ALTER TABLE memberships DROP COLUMN role;
