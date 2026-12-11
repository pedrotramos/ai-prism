### Added

- **Model provider marks** (base of the interface revamp). New `providerMarks` library and `ProviderMark` and
  `McpMark` components: each model gets its provider's monochrome mark (Claude, OpenAI, Gemini,
  DeepSeek, Zhipu, Kimi, Qwen, Meta) drawn in `currentColor`, and MCP has its own. The mark comes from the provider registered
  in the catalog and, for models without a known provider (for example endpoints added by the administrator), from the model
  id; anything that does not match gets a neutral dot. Without a title, the mark is decorative (`aria-hidden`); with a title, the
  provider name is the accessible label. The SVG paths come from lobe-icons (MIT), credited in `THIRD_PARTY_NOTICES.md`. The
  three READMEs gain the trademarks line. No screen uses the components yet.
