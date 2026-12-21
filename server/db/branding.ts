// Organization UI Branding persistence backed by existing `app_settings`
// (migration 0007, key = 'ui_branding'). Everyone reads it on app load; writes
// require the admin flag (enforced by RLS on app_settings) and record an
// admin_audit entry in the same transaction.

import { withTx } from './pool.ts'
import type { Ident } from './pool.ts'
import { actorHash, recordAdminAction } from '../audit.ts'
import { cleanBrandingImages } from '../domains/branding/sanitizeDsHtml.ts'
import { DEFAULT_BRANDING, normalizeBranding } from '../../shared/branding.ts'
import type { UiBranding } from '../../shared/branding.ts'

export const BRANDING_KEY = 'ui_branding'
const CACHE_TTL_MS = 15_000

let cache: { value: UiBranding; ts: number } | null = null

export function invalidateBrandingCache(): void {
  cache = null
}

/** Reads the org UI branding (any authenticated user). Cached per process for 15s. */
export async function getUiBranding(userEmail: Ident, userToken: Ident): Promise<UiBranding> {
  if (cache && Date.now() - cache.ts < CACHE_TTL_MS) return cache.value
  const value = await withTx(userEmail, userToken, async (c) => {
    const r = await c.query(`SELECT value, updated_at FROM app_settings WHERE key = $1`, [BRANDING_KEY])
    const row = r.rows[0] as { value?: unknown; updated_at?: Date | string } | undefined
    if (!row?.value) return { ...DEFAULT_BRANDING, lightSurfaces: {}, darkSurfaces: {} }
    // rows written while #286 was live may hold an SVG the cleaner would have changed
    const normalized = normalizeBranding(cleanBrandingImages(row.value))
    if (!normalized.updatedAt && row.updated_at) {
      normalized.updatedAt = new Date(row.updated_at).toISOString()
    }
    return normalized
  })
  cache = { value, ts: Date.now() }
  return value
}

/** Saves validated UI branding and records an admin_audit row in one transaction. */
export async function saveUiBranding(
  userEmail: Ident,
  userToken: Ident,
  branding: UiBranding,
  { admin = false }: { admin?: boolean } = {},
): Promise<UiBranding> {
  const toSave: UiBranding = { ...cleanBrandingImages(branding), updatedAt: new Date().toISOString() }
  const saved = await withTx(
    userEmail,
    userToken,
    async (c) => {
      await c.query(
        `INSERT INTO app_settings (key, value, updated_by_hash, updated_at)
         VALUES ($1, $2::jsonb, $3, NOW())
         ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value,
               updated_by_hash = EXCLUDED.updated_by_hash,
               updated_at = NOW()`,
        [BRANDING_KEY, JSON.stringify(toSave), actorHash(userEmail)],
      )
      await recordAdminAction(c, userEmail, {
        action: 'branding.update',
        target: BRANDING_KEY,
        details: {
          enabled: toSave.enabled,
          appName: toSave.appName || null,
          accentColor: toSave.accentColor,
          defaultTheme: toSave.defaultTheme,
          buttonRadius: toSave.buttonRadius,
          headingFont: toSave.headingFont,
          bodyFont: toSave.bodyFont,
          hasLogos: {
            light: Boolean(toSave.logoLight),
            dark: Boolean(toSave.logoDark),
            hero: Boolean(toSave.heroLogoLight || toSave.heroLogoDark),
            icon: Boolean(toSave.iconMark),
            favicon: Boolean(toSave.favicon),
          },
          sourceUrl: toSave.sourceUrl || null,
        },
      })
      return toSave
    },
    { admin },
  )
  cache = { value: saved, ts: Date.now() }
  return saved
}

/** Resets org UI branding back to default AI Prism and records an admin_audit row. */
export async function resetUiBranding(
  userEmail: Ident,
  userToken: Ident,
  { admin = false }: { admin?: boolean } = {},
): Promise<UiBranding> {
  await withTx(
    userEmail,
    userToken,
    async (c) => {
      await c.query(`DELETE FROM app_settings WHERE key = $1`, [BRANDING_KEY])
      await recordAdminAction(c, userEmail, {
        action: 'branding.reset',
        target: BRANDING_KEY,
        details: {},
      })
    },
    { admin },
  )
  const fresh: UiBranding = { ...DEFAULT_BRANDING, lightSurfaces: {}, darkSurfaces: {} }
  cache = { value: fresh, ts: Date.now() }
  return fresh
}
