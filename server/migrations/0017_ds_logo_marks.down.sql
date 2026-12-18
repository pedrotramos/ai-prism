-- 0017_ds_logo_marks (rollback): drops deck_templates.logo_marks.
-- DATA LOSS: the admin's logo marks go with the column; templates fall back to the importer's guess in logo_data_url /
-- logo_light_data_url (which the app kept in step with the marks). Idempotent.
ALTER TABLE IF EXISTS ai_prism.deck_templates DROP COLUMN IF EXISTS logo_marks;
