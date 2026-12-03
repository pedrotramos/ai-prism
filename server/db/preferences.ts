// The caller's own display preferences (migration 0033, user_preferences). A user with no row reads as the defaults (confidence
// shown). Every query names the caller and runs under row-level security (owner-only), so one user can never read or write another's.
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'

export interface UserPreferences {
  showConfidence: boolean
}

export const DEFAULT_PREFERENCES: UserPreferences = Object.freeze({ showConfidence: true })

export async function getUserPreferences(email: Ident, token: Ident): Promise<UserPreferences> {
  return withTx(email, token, async (c: DbClient) => {
    const r = await c.query(`SELECT show_confidence FROM user_preferences WHERE user_email = $1`, [email])
    return r.rows.length ? { showConfidence: r.rows[0].show_confidence === true } : { ...DEFAULT_PREFERENCES }
  }) as Promise<UserPreferences>
}

export async function setShowConfidence(email: Ident, token: Ident, showConfidence: boolean): Promise<UserPreferences> {
  await withTx(email, token, async (c: DbClient) => {
    await c.query(
      `INSERT INTO user_preferences (user_email, show_confidence, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (user_email) DO UPDATE SET show_confidence = EXCLUDED.show_confidence, updated_at = NOW()`,
      [email, showConfidence]
    )
  })
  return { showConfidence }
}
