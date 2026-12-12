### Fixed

- **Switching conversations no longer loses unsaved edits in a studio.** When choosing another conversation in the
  sidebar, opening "Nova conversa" (including inside a project, from Home, Projects or Agents), using "Create with Claude"
  or going back/forward in the browser, any studio with unsaved work (presentation in edit mode or document) now goes
  through its own Save / Discard / Cancel prompt before navigation. Cancel (or a save that fails) keeps the
  conversation, the draft and the URL as they were; discarding or saving leads to the requested conversation. Studios
  with no changes close without a prompt, as before. On browser Back/Forward, which cannot be cancelled, the open
  conversation's URL is restored when the work is kept.

- **Spreadsheet: an accepted AI edit that is not yet saved also goes through the prompt.** If the save failed (or is
  still in progress), switching conversations opens Save / Discard edit / Keep editing, instead of losing the edit
  that only existed in the preview. Two adjustments in the same protected navigation: a second browser Back with the
  prompt open keeps the on-screen conversation URL and follows the first one's destination when the person decides, and
  choosing the conversation that is already open does not ask anything.

- **Spreadsheet: the header X (and Esc / Back on mobile) also respects the prompt.** With an accepted AI edit still
  half saved or failed, closing the studio opens the same Save / Discard edit / Keep editing as navigation; a preview
  that was never accepted still closes without asking.
