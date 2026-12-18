-- 0034_user_tour (rollback): drops ai_prism.user_tour. DATA LOSS: every user's tour state goes with it, so the tour shows once more
-- to everybody after a later re-apply. Idempotent.
DROP TABLE IF EXISTS ai_prism.user_tour;
