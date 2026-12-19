# Documentation

**English** · [Português (Brasil)](pt-BR/README.md) · [Español](es/README.md)

Every guide for AI Prism, by task. English is the reference text; the
[translation status](i18n-status.md) shows which pages exist in Portuguese and
Spanish and whether they are up to date. A few pages are still written in
Portuguese only; they are marked below and get their English text in a later
phase.

## Deploy and run

- [User guide](user-guide.md): how to find your way around the app (top bar, conversation links, composer, messages, what happens when something fails).
- [Setup](setup.md): the one setup path, from a clean clone to a running app (prerequisites, Lakebase, catalog, deploy, first admin, verification, troubleshooting).
- [Onboarding and deployment](onboarding-deployment.md): from an empty workspace to a running app in a few commands (`bundle deploy` + `apps deploy` + `bundle run`).
- [Costs and positioning](costs-and-positioning.md): which Databricks resources AI Prism consumes and why the model pays off.
- [Operations](operations.md): health, logs, proposed SLOs and the runbook for deploy, rollback and diagnosis.
- [Resource tags and cost attribution](tags.md): how the app tags what it creates in the workspace.
- [Fleet governance](fleet-governance.md): owner, naming, guardrails, cost attribution and retirement across several installations.
- [Cost and operations dashboards (AI/BI)](../dashboards/README.md): AI cost audit, usage volume and gateway latency from the system tables.

## Security

- [Security policy](../SECURITY.md): how to report a vulnerability and which controls the app has.
- [Security FAQ](security-faq.md): answers to the usual review objections, split between what the app does and what the platform does.
- [Threat model](security-threat-model.md): assets, actors, trust boundaries, controls and declared gaps.

## Integrations

- [Connecting MCP servers](mcp-connections.md): register an MCP Service in Unity AI Gateway, publish it in the app's MCP catalog and connect it inside AI Prism.
- [Microsoft 365 through Microsoft Graph](mcp-microsoft-graph.md) (Portuguese for now): email and calendar without a Copilot Studio Pro license, through your own MCP server over Graph.
- [Cost reconciliation](cost-reconciliation.md): what each cost figure counts (answer footer, sidebar, `/cost`, Costs tab) and why they differ.
- [Web search and reading](web-search.md): the two native web tools and how to turn them off.
- [Scheduled tasks](schedules.md): how schedules run while you are offline, the one-time deploy step, nothing to rotate, troubleshooting by code, the audit query and the incident runbook. The old [OAuth connection](oauth-connection.md) page is now a pointer to it.

## Develop

- [Contributing](../CONTRIBUTING.md): development flow, tests and QA, commit conventions and pull requests.
- [Performance and load](performance.md): how `npm run loadtest` works, the `EXPLAIN` of the critical queries and the latest measured run.
- [Architecture decision records](adr/README.md) (Portuguese for now): one file per decision. ADRs are not translated; they move to English in a later phase.
- [Glossary](glossary.md): the app's own words in English, Portuguese and Spanish, generated from the UI catalogs.

## Translations

English is canonical. A translation mirrors the English path under
`docs/<locale>/` (`docs/pt-BR/operations.md` translates `docs/operations.md`;
`SECURITY.md` and `CONTRIBUTING.md` become `docs/<locale>/SECURITY.md` and
`docs/<locale>/CONTRIBUTING.md`). The root README is the exception:
`README.pt-BR.md` and `README.es.md`. The list of translated pages and the pages
still pending live in [i18n.json](i18n.json).

Line 1 of each translation records the English version it matches:

```md
<!-- i18n: source=docs/operations.md source-hash=<git blob sha of the English file> status=current -->
```

- `current`: matches that English version.
- `outdated`: English changed and the translation was flagged on purpose; the page shows a banner that points to English.
- `machine`: machine-assisted translation waiting for a native review; also shows a banner.
- `stub`: a short placeholder that points to English.

`scripts/check-docs-i18n.mjs` fails when English changes and a translation still says
`current`, when headings, tables or code blocks diverge, when a code block differs
in anything other than comments, when a relative link or anchor breaks, or when the
language switcher under the title is missing. When you change an English page:

```bash
node scripts/check-docs-i18n.mjs                     # what is out of sync
node scripts/check-docs-i18n.mjs --stamp docs/pt-BR/operations.md                    # after updating the translation
node scripts/check-docs-i18n.mjs --stamp docs/es/operations.md --status outdated     # when you could not update it
node scripts/check-docs-i18n.mjs --report            # regenerate docs/i18n-status.md
node scripts/check-docs-i18n.mjs --glossary          # regenerate docs/glossary.md after a UI copy change
```

Code blocks stay byte-identical across languages: translate only the comments.
When a block holds prose that must be translated (a diagram's labels, for example),
put `<!-- i18n: code-translated en=<sha256-12> -->` on the line above its opening
fence in every language, where `<sha256-12>` is the first 12 hex characters of the
SHA-256 of the English block's body (the lines between the fences). The checker
rejects a marker with no hash or a stale one, so it cannot outlive the English code;
it prints the expected value. For machine-assisted drafts, use the style guide of the language
([pt-BR](pt-BR/.llm-prompt.md), [es](es/.llm-prompt.md)) together with the
[glossary](glossary.md), and have a native speaker review before the status
becomes `current`.

The same script guards two things beyond translations. It fails when a page
advertises a Node.js version older than `engines` in `package.json`. It also fails
when a prohibited name appears in any text file or file name of the repository. The
list lives in [i18n.json](i18n.json) under `prohibited` as salted SHA-256 entries, so the
repository never spells the names. To add names, write them one per line in a private
file outside the repository and run `node scripts/check-docs-i18n.mjs --hash-terms <file>`:
it prints only the entries to paste into `prohibited.terms`. `DOCS_PROHIBITED_TERMS`
(comma separated, for example from a CI secret) adds terms at run time. Matches ignore
case, accents, spaces, hyphens, underscores and line breaks, the error never prints the
term, and with `--ci` an empty list fails.
