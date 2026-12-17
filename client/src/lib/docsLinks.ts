// Documentation the app links to, as file + heading anchor (client/src/lib/docsLinks.test.ts proves each heading exists in the file, so a renamed section cannot leave a dead link).
// The docs exist in pt-BR and es too (docs/pt-BR, docs/es), but the app links no localized docs anywhere else, so these stay on the English source; their anchors differ
// (#auditoria, #auditoría).
const REPO_BLOB = 'https://github.com/pedrotramos/ai-prism/blob/main/'
const link = (file: string, anchor: string) => ({ file, anchor, url: `${REPO_BLOB}${file}#${anchor}` })

export const DOCS_LINKS = {
  /** the audit query for key and token use (docs/schedules.md, section "Audit") */
  schedulesAudit: link('docs/schedules.md', 'audit'),
} as const
