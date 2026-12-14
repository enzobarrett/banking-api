-- Up Migration
ALTER TABLE transactions
ADD COLUMN is_allocated BOOLEAN NOT NULL DEFAULT FALSE;

-- Down Migration
ALTER TABLE transactions
DROP COLUMN is_allocated;
