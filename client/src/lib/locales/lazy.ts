// Catalogs that ship WITH a lazy route chunk instead of the main bundle: the chunk imports this module and registers them (lib/i18n.tsx registerCatalogs),
// so the initial bundle does not pay for strings only that screen reads. Same layout and tests as the eager domains (see catalogs.test.ts).
// Namespaces owned: agentStudio.* (the Agent Studio, components/agentStudio).
import ptAgentStudio from './pt/agentStudio.ts'
import enAgentStudio from './en/agentStudio.ts'
import esAgentStudio from './es/agentStudio.ts'

export const LAZY_DOMAINS = ['agentStudio']

export const LAZY_PARTS: Record<string, Record<string, Record<string, string>>> = {
  pt: { agentStudio: ptAgentStudio },
  en: { agentStudio: enAgentStudio },
  es: { agentStudio: esAgentStudio },
}
