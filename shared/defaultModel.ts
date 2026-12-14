// The single source of truth for "which model is the default". The client (picker badge, a new chat, reset-to-default) and the
// server (a request that names no model) both call these, so they cannot disagree.
//
// Smart Routing available (policy `on` and all three tiers resolve): the default is Auto. Otherwise it is the admin's first
// catalog model, exactly as before. An explicit choice (a concrete model the user picked or saved as their preference) always wins.
// Tests: shared/defaultModel.test.ts.

export const AUTO_MODEL = 'auto'

interface Entry {
  id: string
}

/** The model a chat starts on when nothing was chosen: Auto while routing is available, else the first catalog model. */
export function defaultChatModelId(models: readonly Entry[], routingAvailable: boolean): string | undefined {
  return routingAvailable ? AUTO_MODEL : models[0]?.id
}

/** Does the "Default" badge belong on this picker entry? Exactly one entry: Auto when routing is available, else the first model. */
export function isDefaultEntry(entryId: string, models: readonly Entry[], routingAvailable: boolean): boolean {
  return entryId === defaultChatModelId(models, routingAvailable)
}

/**
 * The model a NEW chat starts on. A saved preference that is still valid is kept (a catalog model, or Auto while routing is
 * available); a missing, removed or no-longer-valid one resolves to the default.
 */
export function newChatModelId({ preferred, models, routingAvailable }: { preferred?: string | null; models: readonly Entry[]; routingAvailable: boolean }): string | undefined {
  if (preferred === AUTO_MODEL && routingAvailable) return AUTO_MODEL
  if (preferred && preferred !== AUTO_MODEL && models.some((m) => m.id === preferred)) return preferred
  return defaultChatModelId(models, routingAvailable)
}

/**
 * Server: is this turn request an Auto one? The `auto` sentinel always is (the policy mode then decides whether the router runs);
 * a request that names NO model is Auto only while routing is available. A concrete model is never routed.
 */
export function isAutoRequest(requested: unknown, routingAvailable: boolean): boolean {
  if (requested === AUTO_MODEL) return true
  if (requested === undefined || requested === null || requested === '') return routingAvailable
  return false
}
