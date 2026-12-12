### Fixed

- **The expanded "Result" of Genie One and Genie Agents no longer shows raw HTML tags.** The
  `<details><summary>` blocks become real collapsible sections (nested, with native keyboard and screen reader support),
  instruction comments to the agent disappear, and tables, lists, code and links still go through the safe markdown
  renderer. The content is filtered by an allowlist: `script`, `style`, `img onerror` and other
  tags are removed, never injected. Applies to any tool result with the same format.
