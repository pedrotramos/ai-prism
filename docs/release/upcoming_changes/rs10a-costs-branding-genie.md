### Changed

- **Costs, branding and Genie modules moved into domains**: `costs`, the design-system branding modules (`brandingAgent`, `brandingFonts`, `dsStylesheet`, `sanitizeDsHtml`, `dsCardKinds`) and the Genie modules (`genie`, `genieExport`, `genieProvenance`, `genieReadOnlyToken`, `genieSeed`, `systemOne`) now live in `server/domains/{costs,branding,genie}/`, with their routes and tests. Only import paths changed: there is no behaviour change, and the route table is identical.
