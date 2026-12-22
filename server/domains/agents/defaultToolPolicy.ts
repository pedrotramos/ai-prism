// The tool policy the agent routes read when a caller injects none (a lazy import keeps the db layer out of the route module's load).
export async function defaultToolPolicy(who: { email: string; token: string }): Promise<Record<string, boolean>> {
  const { getToolPolicy } = await import('../../db/toolPolicy.ts')
  return getToolPolicy(who.email, who.token)
}
