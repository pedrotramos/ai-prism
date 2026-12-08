### Added

- The runtime behind Studio agents: the graph schema and node catalog (trigger, llm, agent, if, merge, approval and two outputs), `validateGraph` per trigger, and `runGraph` with step, time, concurrency and output caps. The agent node runs the chat tool loop with the invoker's own token and policy, never offers another agent (depth 1) and withholds outward sends until an approval node is approved. Run time is metered by one clock: node and run time limits count active time only, time spent waiting for an approval has its own budget (300 s) and count (20), and the caller's wall limit is never paused. No routes or screens use it yet.

### Changed

- The model and tool loop of a chat turn moved from `server/turn.ts` into `server/modelToolLoop.ts`, with no change in behaviour for chat, continue and regenerate.
