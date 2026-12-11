### Fixed

- **The tool timer now counts every second.** While a tool runs in chat, the counter
  advanced only every ~7 s, when a progress notice arrived from the server. Now it counts in the browser, from
  the start of the call, and stops at the final time reported by the server. Only the counter is redrawn every
  second (`client/src/lib/secondClock.ts`); the rest of the message is untouched.
