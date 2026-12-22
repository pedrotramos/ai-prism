// Public barrel of the prism-block pipeline: the bodies live in ./blocks/*.ts (RS-12); importers keep using this path.
export { MAX_BLOCKS, extractPrismBlocks, stripBlockPlaceholders } from './blocks/extract.ts'
export type { UncertaintyContext } from './blocks/extract.ts'
export { sanitizeHtmlDeck, sanitizeDeckOutline, extractDeckOutline, clientWorkingSlides, MAX_TWEAK_IMAGES, parseInlineImages, spliceAttachedImages } from './blocks/deckBlocks.ts'
export { sanitizeQuestionAnswers, sanitizeSpreadsheet, sanitizeDocument, MAX_UNCERTAINTY_ITEMS, evidenceDates, sanitizeUncertainty, numberUncertaintySources } from './blocks/sanitizers.ts'
export type { UncertaintyOptions } from './blocks/sanitizers.ts'
export { usableIconAssets, usableImageAssets, hasRichDesignSystem } from './blocks/templateHints.ts'
export { hasDataIntent, shouldClassifyIntent, hasScheduleSignal, wantsSchedule, wantsLiveData, webFallbackDirective, detectCapabilities, SYSTEM_SKILLS, activeSystemSkills } from './blocks/capabilities.ts'
export { buildBlocksInstruction, groundingDirective, buildNewCandidatesHint } from './blocks/instructions.ts'
