// The caller's first-visit tour state (migration 0034, user_tour). A user with no row reads as not_started. Every query names the
// caller and runs under row-level security (owner-only), so one user can never read or write another's.
//
// The route talks to a TourStore, not to SQL: if the per-user preferences store (user_preferences, PR #229) lands and this state
// should live there, only pgTourStore changes.
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'

export const TOUR_STATUSES = ['not_started', 'skipped', 'completed'] as const
export type TourStatus = (typeof TOUR_STATUSES)[number]
export const MAX_TOUR_STEP = 20

export interface TourState {
  status: TourStatus
  /** the last step shown, 0-based */
  step: number
}

export const DEFAULT_TOUR: TourState = Object.freeze({ status: 'not_started', step: 0 })

export interface TourStore {
  read(email: Ident, token: Ident): Promise<TourState>
  /** Stores `state`: the write that ARRIVES last is the one kept (no client clock, no precondition). Answers with the stored row. */
  write(email: Ident, token: Ident, state: TourState): Promise<TourState>
}

export const READ_TOUR_SQL = `SELECT status, step FROM user_tour WHERE user_email = $1`
export const WRITE_TOUR_SQL = `INSERT INTO user_tour (user_email, status, step, updated_at) VALUES ($1, $2, $3, NOW())
         ON CONFLICT (user_email) DO UPDATE SET status = EXCLUDED.status, step = EXCLUDED.step, updated_at = NOW()
         RETURNING status, step`

export const pgTourStore: TourStore = {
  async read(email, token) {
    return withTx(email, token, async (c: DbClient) => {
      const r = await c.query(READ_TOUR_SQL, [email])
      return r.rows.length ? { status: r.rows[0].status, step: r.rows[0].step } : { ...DEFAULT_TOUR }
    }) as Promise<TourState>
  },
  async write(email, token, state) {
    return withTx(email, token, async (c: DbClient) => {
      const w = await c.query(WRITE_TOUR_SQL, [email, state.status, state.step])
      return { status: w.rows[0].status, step: w.rows[0].step }
    }) as Promise<TourState>
  },
}
