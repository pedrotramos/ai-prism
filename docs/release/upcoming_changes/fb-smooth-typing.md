### Changed

- **Steady typing of the answer**: the text of a streamed answer now appears at a constant speed that follows the model's measured output rate (an EWMA of characters per second), so a burst of tokens in one frame is smoothed into steady typing instead of jumps. A backlog raises the speed gradually (bounded), a stall never causes a catch-up sprint, and the end of the turn shows the last words within 1.5 s before the thread is reloaded. Reduced motion and background tabs still show the text at once (`client/src/lib/streamPacer.ts`).
