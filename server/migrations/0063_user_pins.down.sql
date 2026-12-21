-- 0063_user_pins (rollback): drops ai_prism.user_pins. DATA LOSS: every user's pins go with it. Idempotent.
DROP TABLE IF EXISTS ai_prism.user_pins;
