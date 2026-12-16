// The process's token key provider (sched-g-t1's TokenKeyProvider: Unity Catalog secrets, or the env ring only behind SCHEDULES_KEY_STORE=secret_scope), one per process
// so the offline grant and the admin card share one cache and one view of the ring.
import { createTokenKeyProvider } from '../tokenKeyStore.ts'
import type { TokenKeyProvider } from '../tokenKeyStore.ts'

let provider: TokenKeyProvider | null = null
export function sharedTokenKeyProvider(): TokenKeyProvider {
  return (provider ??= createTokenKeyProvider())
}
