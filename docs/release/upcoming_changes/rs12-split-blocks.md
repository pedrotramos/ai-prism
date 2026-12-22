### Changed

- **`blocks.ts` split into `blocks/` modules**: the prism-block pipeline now lives in `server/domains/chat/blocks/` (deck blocks, chart policy, template hints, capabilities, instructions, sanitizers, extraction) behind the same `server/domains/chat/blocks.ts` barrel. There is no behaviour change: the function bodies moved verbatim and the barrel exports the same names.
