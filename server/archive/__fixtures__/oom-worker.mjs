// Test worker for pool.test.ts: allocates until V8 hits resourceLimits.
const keep = []
for (;;) keep.push(new Array(1_000_000).fill(Math.random()))
