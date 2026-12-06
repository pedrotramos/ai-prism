// Who a run acts as, for code far below the runtime that must not have to be
// passed it (2.3.0, row 4A). A scheduled run acts as the app's service
// principal (runAs 'app_sp') but still carries the owner's email for
// ownership and attribution, so any store keyed by user_email would hand it
// the owner's personal secrets. Every per-user credential lookup calls
// assertUserCredentialsAllowed() first: under app_sp it fails closed with
// [sp_no_user_credentials]. AsyncLocalStorage follows the run through awaits,
// timers and fetches, so no layer in between can forget it.
import { AsyncLocalStorage } from 'node:async_hooks'
import { classOfResolverKind } from './scheduler/toolClass.ts'

type RunAs = 'user' | 'app_sp'

// `route` names the kind of unattended run ('schedule': a user's schedule, the one that may never read company data as the app). Sticky like app_sp.
type RunRoute = 'schedule'

const als = new AsyncLocalStorage<{ runAs: RunAs; route: RunRoute | null }>()

/**
 * run `fn` with { runAs } as the current run identity. app_sp is sticky: code
 * already inside an app_sp run can't downgrade it (a nested runGraph with the
 * default runAs 'user', a missing identity); the route is sticky the same way
 */
export function withRunIdentity<T>(identity: { runAs?: RunAs; route?: RunRoute } | null | undefined, fn: () => T): T {
  const runAs: RunAs = currentRunAs() === 'app_sp' ? 'app_sp' : identity?.runAs || 'user'
  const route: RunRoute | null = currentRunRoute() ?? identity?.route ?? null
  return als.run({ runAs, route }, fn)
}

/** 'schedule' inside a user's scheduled run, else null */
export function currentRunRoute(): RunRoute | null {
  return als.getStore()?.route || null
}

/** 'user' | 'app_sp' | null (not inside a run: a plain request) */
export function currentRunAs(): RunAs | null {
  return als.getStore()?.runAs || null
}

export const SP_NO_USER_CREDENTIALS = 'sp_no_user_credentials'
export const SP_NO_COMPANY_DATA = 'sp_no_company_data'

/**
 * The runtime guard under every tool call (invokeTool): inside a user's schedule (route 'schedule') run as the app, a tool whose class is not none/public_web
 * (server/scheduler/toolClass.ts; an unknown kind is company_data) throws { code: 'sp_no_company_data' } BEFORE any network call, whatever admission decided.
 * A Wave-4 agent run (app_sp, no route), a chat and a schedule run on a visit as the user's own token are not affected.
 */
export function assertCompanyDataAllowed(
  kind: unknown,
  makeError: (code: string, message: string) => unknown = (code, message) => Object.assign(new Error(message), { code })
): void {
  if (currentRunAs() !== 'app_sp' || currentRunRoute() !== 'schedule') return
  const c = classOfResolverKind(kind)
  if (c === 'none' || c === 'public_web') return
  throw makeError(SP_NO_COMPANY_DATA, `[${SP_NO_COMPANY_DATA}] uma execução agendada roda como o app e nunca lê dados da empresa; essa ferramenta precisa da identidade do usuário.`)
}

/** throws { code: 'sp_no_user_credentials' } (via `makeError`) inside an app_sp run */
export function assertUserCredentialsAllowed(
  what: string,
  makeError: (code: string, message: string) => unknown = (code, message) => Object.assign(new Error(message), { code })
): void {
  if (currentRunAs() !== 'app_sp') return
  throw makeError(
    SP_NO_USER_CREDENTIALS,
    `[${SP_NO_USER_CREDENTIALS}] ${what} usa a credencial pessoal de um usuário (Minhas conexões), e uma execução agendada roda como o app: ela nunca usa credenciais de usuários.`
  )
}
