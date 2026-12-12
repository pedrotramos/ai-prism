import { registerCatalogs } from '../../lib/i18n.tsx'
import { LAZY_PARTS } from '../../lib/locales/lazy.ts'

// Imported first by every module that is the entry of the Studio chunk (AgentStudio, AgentStudioEntry): the strings arrive with the chunk, not the main bundle.
registerCatalogs(LAZY_PARTS)
