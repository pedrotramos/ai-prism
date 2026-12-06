-- 0040_turn_runs_maintenance (v2-scope runner-t2, D52): what the lazy maintenance round needs from the database.
--
-- The hourly timer is gone (the database may suspend when nobody uses the app); the first authenticated request after an hour starts the sweeps
-- instead (server/maintenance.ts). Two things in the schema change for that:
--
-- 1. The maintenance identity (no user, app.maintenance = 'on', the same one the retention, ephemeral and share sweeps use) may also stamp
--    `maintenance_last_sweep_at` in app_settings (the claim of the hourly round), next to the existing `retention_last_sweep_at`.
--    The two policies are replaced in place, so the policy total does not move for them.
-- 2. The turn sweep (server/retention.ts runTurnSweep) runs as that identity and needs, on turn_runs / turn_events (prefix aitr_, 5 policies):
--      aitr_maint_runs_read     SELECT  an expired `running` run, a run already recovered (`interrupted` / turn_interrupted: the new row of the
--                                       recovery UPDATE is checked against the SELECT policies) or a run in a TERMINAL status that ended over an hour ago
--      aitr_maint_runs_recover  UPDATE  an expired `running` run -> `interrupted` / turn_interrupted with finished_at set (the lazy recovery, for
--                                       every owner at once; a live run is never touched: "expired" is the server clock, now())
--      aitr_maint_runs_delete   DELETE  a run in a terminal status that ended over 30 days ago (its events go with it, ON DELETE CASCADE)
--      aitr_maint_events_read   SELECT  the events of a run that ended over an hour ago
--      aitr_maint_events_delete DELETE  the same rows: the replay window of a finished run is one hour
--    A `running` row is never visible to them unless its lease lapsed, and never deletable, whatever its finished_at says (status is part of every predicate).
--    A transaction that carries a user never matches them (aip_maintenance() needs an empty user). Content is only ever deleted, never read.
--
-- DDL only, idempotent (drop + create policy). Down: 0040_turn_runs_maintenance.down.sql.

DROP POLICY IF EXISTS aipr_maint_stamp_insert ON ai_prism.app_settings;
CREATE POLICY aipr_maint_stamp_insert ON ai_prism.app_settings FOR INSERT
  WITH CHECK (ai_prism.aip_maintenance() AND key IN ('retention_last_sweep_at', 'maintenance_last_sweep_at'));
DROP POLICY IF EXISTS aipr_maint_stamp_update ON ai_prism.app_settings;
CREATE POLICY aipr_maint_stamp_update ON ai_prism.app_settings FOR UPDATE
  USING (ai_prism.aip_maintenance() AND key IN ('retention_last_sweep_at', 'maintenance_last_sweep_at'))
  WITH CHECK (ai_prism.aip_maintenance() AND key IN ('retention_last_sweep_at', 'maintenance_last_sweep_at'));

DROP POLICY IF EXISTS aitr_maint_runs_read ON ai_prism.turn_runs;
CREATE POLICY aitr_maint_runs_read ON ai_prism.turn_runs FOR SELECT
  USING (
    ai_prism.aip_maintenance()
    AND (
      (status = 'running' AND lease_expires_at < now())
      OR (status = 'interrupted' AND error_code = 'turn_interrupted')
      OR (status <> 'running' AND finished_at < now() - interval '1 hour')
    )
  );

DROP POLICY IF EXISTS aitr_maint_runs_recover ON ai_prism.turn_runs;
CREATE POLICY aitr_maint_runs_recover ON ai_prism.turn_runs FOR UPDATE
  USING (ai_prism.aip_maintenance() AND status = 'running' AND lease_expires_at < now())
  WITH CHECK (ai_prism.aip_maintenance() AND status = 'interrupted' AND error_code = 'turn_interrupted' AND finished_at IS NOT NULL);

DROP POLICY IF EXISTS aitr_maint_runs_delete ON ai_prism.turn_runs;
CREATE POLICY aitr_maint_runs_delete ON ai_prism.turn_runs FOR DELETE
  USING (ai_prism.aip_maintenance() AND status <> 'running' AND finished_at < now() - interval '30 days');

DROP POLICY IF EXISTS aitr_maint_events_read ON ai_prism.turn_events;
CREATE POLICY aitr_maint_events_read ON ai_prism.turn_events FOR SELECT
  USING (
    ai_prism.aip_maintenance()
    AND EXISTS (SELECT 1 FROM ai_prism.turn_runs r WHERE r.id = turn_events.run_id AND r.status <> 'running' AND r.finished_at < now() - interval '1 hour')
  );

DROP POLICY IF EXISTS aitr_maint_events_delete ON ai_prism.turn_events;
CREATE POLICY aitr_maint_events_delete ON ai_prism.turn_events FOR DELETE
  USING (
    ai_prism.aip_maintenance()
    AND EXISTS (SELECT 1 FROM ai_prism.turn_runs r WHERE r.id = turn_events.run_id AND r.status <> 'running' AND r.finished_at < now() - interval '1 hour')
  );
