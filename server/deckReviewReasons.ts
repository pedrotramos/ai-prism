// The refusal reasons of the deck review, in a module with no imports so that the baseline harness (scripts/deck-visual-baseline.mjs) and the server read the
// SAME lists: a reason added here is a guard violation there without a second edit (S7 QA r2: the harness list had drifted).
/** The content-guard verdicts (checkContent): a candidate refused for one of these changed what the slide says. */
export const GUARD_REASONS = [
  'no_section',
  'unsafe',
  'remote_image',
  'asset_invented',
  'asset_dropped',
  'figure_dropped',
  'figure_changed',
  'numbers_dropped',
  'numbers_invented',
  'text_drift',
] as const
/** Every reason a fix candidate can be refused for: the one allowlist the counts that leave the server are keyed by. */
export const REJECT_REASONS = [...GUARD_REASONS, 'budget', 'empty', 'identical', 'fix_failed', 'render_failed', 'not_better', 'vision_not_better'] as const
