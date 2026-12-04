-- 0037_model_routing (v2-scope routing T4): the per-answer record of the smart-routing decision.
--
-- chat_messages.model_route  JSONB  what the OpenJev router saw and decided for this answer (mode, route, applied, the decision with
--                                   its tier / model / reasoning level / source / floors / confidences, the router's status and
--                                   latency, and the tokens the router call cost). NULL = a message written before this column, a
--                                   user message, or a turn that was not part of routing (mode off, a headless run). It holds no
--                                   prompt or answer text. The column rides chat_messages' existing owner and live-share policies:
--                                   no table, no policy and no function is added.
-- DDL only and idempotent (nothing is seeded: the org policy lives in app_settings['model_routing'], absent = shadow).
ALTER TABLE ai_prism.chat_messages ADD COLUMN IF NOT EXISTS model_route JSONB;
