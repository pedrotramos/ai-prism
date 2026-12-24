### Fixed

- **Composer has breathing room beside a studio**: with a deck, spreadsheet or document open next to the chat, the prompt box now keeps horizontal padding like the thread, so its focus ring and left border stay fully visible instead of overflowing the narrow column (`client/src/app/ChatView.tsx`).
- **Turn rail no longer overlaps the chat**: with a studio open, the thread reserves a left gutter for the turn navigator. The turn being read is highlighted by colour only; a tick grows longer only on hover or keyboard focus (`client/src/components/turnRail/TurnRail.tsx`). Behaviour without a studio is unchanged.
