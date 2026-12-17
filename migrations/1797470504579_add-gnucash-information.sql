-- Up Migration
ALTER TABLE accounts
ADD COLUMN gnucash_db TEXT,
ADD COLUMN gnucash_account TEXT;

-- Down Migration
ALTER TABLE accounts
DROP COLUMN gnucash_db,
DROP COLUMN gnucash_account;
