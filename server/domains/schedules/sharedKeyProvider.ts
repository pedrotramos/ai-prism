// The process's token key provider (sched-g-t1's TokenKeyProvider; sched-k-secret-scope: the composite one), one per process so the offline grant, the rotation and the
// admin card share one cache and one view of the ring. Its backend comes from the deploy's config (SCHEDULES_KEY_STORE): Unity Catalog secrets or the app's own secret scope.
import { createTokenKeyProvider } from '../../tokenKeyStore.ts'
import type { TokenKeyProvider } from '../../tokenKeyStore.ts'

let provider: TokenKeyProvider | null = null
export function sharedTokenKeyProvider(): TokenKeyProvider {
  return (provider ??= createTokenKeyProvider())
}
