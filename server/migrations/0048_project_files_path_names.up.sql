-- 0048_project_files_path_names (v2-scope archive-b31-3, design-sources-attachments §B.4 "Projects flow"): a ZIP uploaded as a project
-- reference file becomes one project_files row per readable member, named `archive/relative/path`. 0005 forbade '/' in the name and
-- capped it at 255 characters (a flat file name); this recreates that CHECK without the '/' rule and with a 512-character cap.
-- Kept: the name is never empty and never carries a backslash. Direct uploads are still flattened to their last path segment by the
-- route (safeFileName); only archive members carry '/', built from the guard's validated relative path (no '..', no leading '/').
-- No new table, so no RLS or grants change. DDL only. Needs the table owner. Idempotent (drop-if-exists then add).
ALTER TABLE ai_prism.project_files DROP CONSTRAINT IF EXISTS project_files_name_check;
ALTER TABLE ai_prism.project_files ADD CONSTRAINT project_files_name_check
  CHECK (name <> '' AND length(name) <= 512 AND strpos(name, E'\\') = 0);
