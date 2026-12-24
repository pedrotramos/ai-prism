// The model of a node that names none. The chat reads the caller's model catalog before it picks a default (a cold process only knows the
// static list, which an admin may have changed); a run must too. And when the workspace lists its chat endpoints, a default it does not
// serve is skipped for the first offered one it does, so the simplest agent runs instead of failing on a model that is not there.
export interface RunModelDeps {
  loadCatalog: (who: { email: string; token: string }) => Promise<{ id: string }[]>
  listEndpoints: (token: string) => Promise<{ id: string }[]>
}

const realDeps: RunModelDeps = {
  loadCatalog: async (who) => (await import('../../../models.ts')).getUserModels(who),
  listEndpoints: async (token) => (await import('../../../serving.ts')).listChatEndpoints(token),
}

export async function resolveRunModel(who: { email: string; token: string }, deps: RunModelDeps = realDeps): Promise<string> {
  const offered = await deps.loadCatalog(who)
  const { pickModelId } = await import('../../../models.ts')
  const first = pickModelId(offered, undefined, '')
  const served = await deps.listEndpoints(who.token).catch(() => [] as { id: string }[]) // best-effort: an empty or failed list is not evidence
  if (!served.length || served.some((s) => s.id === first)) return first
  return offered.find((m) => served.some((s) => s.id === m.id))?.id ?? first
}
