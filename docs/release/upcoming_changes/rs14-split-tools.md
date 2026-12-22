### Changed

- **`server/domains/chat/tools.ts` split into `tools/`**: the chat tool module is now a barrel over `server/domains/chat/tools/` (`types`, `common`, `builtinDefs`, `ucFunctions`, `genieOne`, `mcpDefs`, `build`, `invoke`, `sources`). Function bodies moved verbatim, the barrel exports the same names, and there is no behavior change.
