### Added

- **The model reformats a chart it already made, without resending the data (`update_chart`).** On another turn, asking "destaque o Sul",
  "tire os rótulos" or "troque para linhas" changes only the type and the format: axes, labels, legend, highlight, annotations, numbers,
  colors and title. The format goes as a merge patch (a new value replaces, `null` removes, a list replaces entirely),
  and the data stays exactly the same. A `data` key is refused with `unknown_key`, a type that does not fit the data comes back
  with the `compatible_types` list, and the result is a new chart right below the original (`derivedFrom`), which stays in the
  conversation. The tool only appears when the chat already has a chart, and applies on the three turn routes (chat, continue and regenerate).
- **`update_chart` isolation:** another person's message, another conversation of the same person, a deleted message, a chart
  that became a table and a malformed id all get the same "não encontrado" response.
