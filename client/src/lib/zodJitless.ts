// Side-effect module: zod 4 in the browser must not probe `new Function('')` (JIT). The probe is swallowed, but the browser still reports an enforced
// script-src `eval` violation under our CSP, which we never loosen. Import this FIRST in every browser entry (and before any contract schema).
import { config } from 'zod/v4/core'

config({ jitless: true })
