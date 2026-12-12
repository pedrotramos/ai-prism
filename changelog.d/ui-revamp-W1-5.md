### Changed

- **Studios panel and presentation editor in the new design.** The panel header now shows the type icon,
  the name with the line "Apresentação · N slides", undo and redo (in the deck, while editing), the ink export button
  (`--action`/`--on-action`) and close. The panel width now comes from `--panel-w` (`min(46vw, 760px)`,
  minimum 420 px); up to 1100 px it floats over the chat as a dialog, with a focus trap, and below 768 px it takes the
  full screen. In the deck editor, the toolbar becomes a vertical rail beside the canvas, the left column
  gains the Slides and Layers tabs (keyboard navigable, with the element tree keyboard accessible) and the right column
  becomes the Design panel. When an element is selected, a quick bar offers "Ajustar com IA", "Mais executivo",
  "Encurtar" and "Traduzir" on top of the element-scoped AI that already existed, with the usual Accept/Discard preview. Slides
  still render through the loaded design system, with no app tokens. No version selector,
  comments or presence, and no share button in the panel.
