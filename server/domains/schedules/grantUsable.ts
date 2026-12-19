// Whether an owner's offline grant can run a schedule right now (sched-resume-grant). Resuming a schedule with no usable grant would only get it
// fail on the next fire (`not_authorized`) and pause itself again, so the routes refuse it up front with 409 `grant_required` and the client opens
// the authorization. Usable = the grant is `active` or `expiring` (expiring still runs until its date). none / invalid (revoked, expired, identity or
// scope mismatch, undecryptable...) are not. A failed read is not usable either (closed): the user is asked, never silently resumed.
import type { GrantView } from '../../../shared/schedulesOauth.ts'

/** The slice of OfflineGrant the routes need: the OWNER's own view by e-mail. Never a token. */
export type GrantStateFn = (ownerEmail: string) => Promise<GrantView>

export async function grantUsable(state: GrantStateFn, ownerEmail: string): Promise<boolean> {
  try {
    const v = await state(ownerEmail)
    return v.state === 'active' || v.state === 'expiring'
  } catch {
    return false
  }
}
