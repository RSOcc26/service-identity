-- Up Migration

-- A company whose last member was deleted is deactivated (soft-deleted), never removed
ALTER TABLE companies
  ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deactivated'));

-- Down Migration

ALTER TABLE companies DROP COLUMN status;
