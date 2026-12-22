// The chat turn: the three routes that produce an assistant answer (POST
// /api/chat, /api/sessions/:id/continue, /api/sessions/:id/messages/:messageId/
// regenerate) and everything they share — history windowing, tool resolution,
// the tool-calling loop (runAssistantTurn), notices, deck outline expansion and
// artifact persistence. Per-turn post-processing must run on all three routes:
// it lives once in prepareTurn/finishTurn, and a per-session lock
// (server/turnLock.js) lets only one turn run per session at a time.
//
// RS-13: this file is the public barrel. The body lives in ./turn/ (one module per
// responsibility, no import cycles: turnBarrel.test.ts); importers keep using this path.
export { default } from './turn/routes.ts'
export { attachImagesToLastUserTurn } from './turn/context.ts'
export { attachmentsOf, applyBlocksDroppedNotice, applyImageFallbackNotice, applyToolPolicyNotice, applyOfflineNotice } from './turn/notices.ts'
export type { ImageFallback } from './turn/notices.ts'
export { turnDeps, refusalCharge, registerTurnContextProvider, registerTurnCompletionHook } from './turn/engine.ts'
export { resolveTurnImageChoice, resolveTurnImageModel } from './turn/options.ts'
export { awaitSessionDrain, createTurnCancel } from './turn/cancel.ts'
export { userSide, userSideEvidence } from './turn/routing.ts'
export { runTurnHeadless } from './turn/headless.ts'
export type { HeadlessTurnInput, HeadlessTurnResult } from './turn/headless.ts'
export { startScheduledTurn } from './turn/scheduled.ts'
export { toolCallLabel } from './toolLabels.ts'
