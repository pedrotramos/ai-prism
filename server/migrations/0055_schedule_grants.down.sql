-- 0055_schedule_grants (rollback): drops schedule_grants with its policy. DATA LOSS: every stored refresh token goes with it, so every user who authorized an
-- offline schedule has to authorize again. Nothing else references the table. Needs the table owner. Idempotent.
DROP TABLE IF EXISTS ai_prism.schedule_grants;
