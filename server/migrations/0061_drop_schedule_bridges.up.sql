-- 0061_drop_schedule_bridges (v2-scope sched-g-t8): the jobs-based schedules path (the user's "bridge" job and its registration) is retired. Scheduled runs happen in
-- the app process with the owner's offline grant (0055 schedule_grants), so nothing reads or writes schedule_bridges any more. DATA LOSS by design: every registered
-- bridge row goes with the table; the Databricks jobs those rows pointed at belong to the users and are NOT touched here (docs/schedules.md has the tag-based cleanup
-- snippet for admins). The other four 0054 tables are untouched. Idempotent. The down file recreates the table EMPTY.
DROP TABLE IF EXISTS ai_prism.schedule_bridges;
