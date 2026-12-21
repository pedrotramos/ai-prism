// Localized text of the built-in ("system") skills. The server sends pt-BR text
// (SYSTEM_SKILLS in server/domains/chat/blocks.ts); the UI shows the catalog text keyed by the
// skill's name (skills.system.<name>.title / .description), and keeps the server
// text when the catalogs do not know the name (a newer server, a future skill).
// Only a system skill is touched: an authored skill's title is the user's own.
export const SYSTEM_SKILL_NAMES = [
  'deck-generation',
  'spreadsheet-generation',
  'chart-generation',
  'pptx-adjust',
  'image-generation',
  'document-generation',
]

/** `skill` with its title/description in the UI language when it is a known system skill. */
export function localizedSkill<S extends { name?: string; scope?: string; system?: boolean; title?: string; description?: string } | null | undefined>(
  t: (key: string) => string,
  skill: S,
): S {
  if (!skill || !(skill.scope === 'system' || skill.system === true) || !SYSTEM_SKILL_NAMES.includes(skill.name as string)) return skill
  const pick = (field: 'title' | 'description') => {
    const key = `skills.system.${skill.name}.${field}`
    const v = t(key)
    return v === key ? skill[field] : v
  }
  return { ...skill, title: pick('title'), description: pick('description') } as S
}
