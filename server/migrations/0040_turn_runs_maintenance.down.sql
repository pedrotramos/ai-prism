-- 0040_turn_runs_maintenance (rollback): drops the five aitr_maint_* policies and puts the two maintenance stamp policies back to 0007's (the
-- retention stamp only). Idempotent. No data changes.
DROP POLICY IF EXISTS aitr_maint_events_delete ON ai_prism.turn_events;
DROP POLICY IF EXISTS aitr_maint_events_read ON ai_prism.turn_events;
DROP POLICY IF EXISTS aitr_maint_runs_delete ON ai_prism.turn_runs;
DROP POLICY IF EXISTS aitr_maint_runs_recover ON ai_prism.turn_runs;
DROP POLICY IF EXISTS aitr_maint_runs_read ON ai_prism.turn_runs;

DROP POLICY IF EXISTS aipr_maint_stamp_insert ON ai_prism.app_settings;
CREATE POLICY aipr_maint_stamp_insert ON ai_prism.app_settings FOR INSERT
  WITH CHECK (ai_prism.aip_maintenance() AND key = 'retention_last_sweep_at');
DROP POLICY IF EXISTS aipr_maint_stamp_update ON ai_prism.app_settings;
CREATE POLICY aipr_maint_stamp_update ON ai_prism.app_settings FOR UPDATE
  USING (ai_prism.aip_maintenance() AND key = 'retention_last_sweep_at')
  WITH CHECK (ai_prism.aip_maintenance() AND key = 'retention_last_sweep_at');
