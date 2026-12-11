### Changed

- **Agents and Costs icons from the mockup.** The side navigation and the settings use the mockup's
  robot (Agents) and coins (Costs); magnifier, folder, moon/sun, shield, plug, users, copy, link and
  bell also follow the mockup's strokes, with the same thickness as the other icons.
- **Aligned cost bars.** In the Costs tab, the value and the percentage come before the bar, in a
  fixed right-aligned column: all bars start and end at the same point.
- **Chat focus on the rounded container.** The rectangular ring inside the field goes away; keyboard
  focus appears as an outline (focus token color) around the whole rounded container.
- **Select arrow moved away from the edge.** Every native `<select>` draws the same arrow, inset
  from the edge, and the text never passes under it (`client/src/index.css`).
- **"Disponível" centered with the Verify button** in the web search resolution list (admin Tools).

### Added

- **Web search as a default tool in the tools menu.** When the admin enables it and some backend is
  available, it appears under "Ferramentas ativas" (icon, name, description, switch), counts toward
  the total and the icon stack of the composer. The switch is per conversation: turning it off
  writes `{ kind: 'web-search', off: true }` and the server stops offering `web_search` in that turn
  (chat, continue and regenerate share `prepareTurn`). `GET /api/tool-policy` gained the `webSearch`
  field.
