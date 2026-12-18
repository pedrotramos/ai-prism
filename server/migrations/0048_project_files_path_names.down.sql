-- 0048_project_files_path_names (rollback): restores the 0005 rule (a flat name of at most 255 characters, no '/', no backslash).
-- It does NOT rewrite data: if any project_files row already holds a name with '/' or longer than 255 characters (an archive member),
-- the ADD CONSTRAINT fails and the whole rollback aborts, naming the check, so nothing is lost silently. Delete or rename those rows
-- first (they are the `archive/path` members of an uploaded ZIP). Idempotent.
ALTER TABLE ai_prism.project_files DROP CONSTRAINT IF EXISTS project_files_name_check;
ALTER TABLE ai_prism.project_files ADD CONSTRAINT project_files_name_check
  CHECK (name <> '' AND length(name) <= 255 AND strpos(name, '/') = 0 AND strpos(name, E'\\') = 0);
