### Changed

- **Duplicated helpers now live in one place each**: `databricksHost()` (12 identical copies, `server/lib/workspaceHost.ts`), `isForbiddenScope`, `colLetter`, `cookieOf`, `defaultToolPolicy`, `ext` (`shared/fileExt.ts`), the route `fail` 500 handler (`server/lib/failInternal.ts`), `withTokens` and the Costs page `StatePanel`/`LoadingRows` are merged with no behaviour change, and the merged workspace-host and forbidden-scope helpers have dedicated tests.
